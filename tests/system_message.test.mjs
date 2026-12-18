import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function setup(stored = new Map()) {
    const elements = new Map();
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, {
                value: "", textContent: "", style: {}, innerHTML: "", scrollTop: 0,
                classList: { add() {}, remove() {}, contains() { return false; } }
            });
            return elements.get(id);
        }
    };
    const localStorage = {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value)
    };
    const context = vm.createContext({ document, localStorage, console, location: { protocol: "http:" } });
    const names = ["storage", "settings", "tool_registry", "settings_modal", "agent_loop"];
    const modules = new Map();
    for (const name of names) {
        const source = await readFile(new URL(`../public/${name}.js`, import.meta.url), "utf8");
        modules.set(`./${name}.js`, new vm.SourceTextModule(source, { context }));
    }
    const sent = [];
    const state = { activeSessionId: "chat", cachedFiles: [] };
    const log = { storage: { warn() {} }, api: { warn() {}, error() {} } };
    const stubs = {
        "./logger.js": { log },
        "./api.js": { apiUrl: (path) => path, getApiBase: () => "", apiJson: async () => ({ features: {} }) },
        "./memory_panel.js": { initMemoryPanel() {}, refreshMemoryPanel() {} },
        "./commands_panel.js": { initCommandsPanel() {}, refreshCommandsPanel() {} },
        "./util.js": { formatBytes() {}, isHtmlFileName() {} },
        "./files_db.js": { saveFileToDB() {}, deleteFileFromDB() {} },
        "./state.js": { state, getActiveSession: () => ({ id: "chat" }) },
        "./file_peek.js": { openFilePeek() {} },
        "./explorer.js": { renderExplorerTree() {}, syncAllFileViews() {}, startNewEmptyFileFlow() {} },
        "./chat_view.js": { appendSystemMessage() {}, renderActiveSessionChat() {} },
        "./sessions.js": { updateContextMeter() {} },
        "./composer.js": { setBusyState() {} },
        "./run_state.js": { runningSessions: new Set(), generationNotices: new Map() },
        "./chat_api.js": { sendChat: async (body) => sent.push(body), stopChat() {} },
        "./chat_sync.js": { flushSessions: async () => {} },
        "./tool_bridge.js": { takeStageTouched() {} },
        "./tools/llama.js": { schemas: [], handlers: {} },
        "./tools/sandbox.js": { schemas: [], handlers: {} },
        "./tools/window.js": { schemas: [], handlers: {}, renderStage() {} }
    };
    const synthetic = new Map();
    function link(specifier) {
        if (modules.has(specifier)) return modules.get(specifier);
        if (!synthetic.has(specifier)) {
            const values = stubs[specifier];
            assert.ok(values, `Unexpected import ${specifier}`);
            synthetic.set(specifier, new vm.SyntheticModule(Object.keys(values), function () {
                for (const [name, value] of Object.entries(values)) this.setExport(name, value);
            }, { context }));
        }
        return synthetic.get(specifier);
    }
    for (const module of modules.values()) {
        if (module.status === "unlinked") await module.link(link);
        if (module.status === "linked") await module.evaluate();
    }
    const registry = modules.get("./tool_registry.js").namespace;
    await registry.loadServerFeatures();
    return {
        stored, elements, sent, registry, state,
        settings: modules.get("./settings.js").namespace,
        modal: modules.get("./settings_modal.js").namespace,
        agent: modules.get("./agent_loop.js").namespace
    };
}

test("custom system instructions persist and are appended to new chat requests", async () => {
    const app = await setup();
    const original = app.registry.getSystemPrompt();
    await app.modal.openSettingsModal();
    assert.equal(app.elements.get("cfg-system-message").value, "");
    app.state.lastExactTokens = 100;
    app.elements.get("cfg-system-message").value = "Answer in Spanish.\nKeep examples short.";
    app.modal.saveSettingsFromModal();
    assert.equal(app.state.lastExactTokens, null);
    assert.equal(app.settings.getSettings().systemMessage, "Answer in Spanish.\nKeep examples short.");
    await app.agent.processUserMessage("hello");
    assert.equal(app.sent[0].system_prompt,
        `${original}\n\nUSER SYSTEM INSTRUCTIONS:\nAnswer in Spanish.\nKeep examples short.`);

    const reloaded = await setup(app.stored);
    await reloaded.modal.openSettingsModal();
    assert.equal(reloaded.elements.get("cfg-system-message").value, "Answer in Spanish.\nKeep examples short.");
    reloaded.elements.get("cfg-system-message").value = "";
    reloaded.modal.saveSettingsFromModal();
    await reloaded.agent.processUserMessage("next");
    assert.equal(reloaded.sent[0].system_prompt, original);
    assert.equal(app.sent[0].system_prompt.includes("Answer in Spanish."), true);
});

test("missing, invalid, and whitespace-only instructions leave the built-in prompt unchanged", async () => {
    const app = await setup();
    const original = app.registry.getSystemPrompt();
    app.settings.saveSettings({ systemMessage: 123 });
    assert.equal(app.settings.getSettings().systemMessage, "");
    app.settings.saveSettings({ systemMessage: "  \n " });
    await app.agent.processUserMessage("hello");
    assert.equal(app.sent[0].system_prompt, original);
});

test("reasoning effort is persisted and sent only when selected", async () => {
    const app = await setup();
    await app.modal.openSettingsModal();
    assert.equal(app.elements.get("cfg-reasoning-effort").value, "");
    await app.agent.processUserMessage("default");
    assert.equal("reasoning_effort" in app.sent[0], false);

    app.elements.get("cfg-reasoning-effort").value = "high";
    app.modal.saveSettingsFromModal();
    assert.equal(app.settings.getSettings().reasoningEffort, "high");
    await app.agent.processUserMessage("reasoning");
    assert.equal(app.sent[1].reasoning_effort, "high");

    const reloaded = await setup(app.stored);
    await reloaded.modal.openSettingsModal();
    assert.equal(reloaded.elements.get("cfg-reasoning-effort").value, "high");
});

test("max tokens per turn defaults to no limit, persists, and is sent with chat requests", async () => {
    const app = await setup();
    await app.modal.openSettingsModal();
    assert.equal(app.elements.get("cfg-max-tokens").value, "0");
    await app.agent.processUserMessage("default");
    assert.equal(app.sent[0].max_tokens, 0);

    app.elements.get("cfg-max-tokens").value = "8192";
    app.modal.saveSettingsFromModal();
    await app.agent.processUserMessage("capped");
    assert.equal(app.sent[1].max_tokens, 8192);

    const reloaded = await setup(app.stored);
    await reloaded.modal.openSettingsModal();
    assert.equal(reloaded.elements.get("cfg-max-tokens").value, "8192");
    reloaded.elements.get("cfg-max-tokens").value = "-5";
    reloaded.modal.saveSettingsFromModal();
    assert.match(reloaded.elements.get("settings-msg").textContent, /whole number/);
    assert.equal(reloaded.settings.getSettings().maxTokens, 8192);
});

test("context meter limit can be set and cleared", async () => {
    const app = await setup();
    await app.modal.openSettingsModal();
    assert.equal(app.settings.getSettings().ctxLimit, null);
    assert.equal(app.elements.get("cfg-ctx").value, "");

    app.elements.get("cfg-ctx").value = "65536";
    app.modal.saveSettingsFromModal();
    assert.equal(app.settings.getSettings().ctxLimit, 65536);

    const reloaded = await setup(app.stored);
    await reloaded.modal.openSettingsModal();
    assert.equal(reloaded.elements.get("cfg-ctx").value, "65536");
    reloaded.elements.get("cfg-ctx").value = "5";
    reloaded.modal.saveSettingsFromModal();
    assert.match(reloaded.elements.get("settings-msg").textContent, /at least 1024/);
    assert.equal(reloaded.settings.getSettings().ctxLimit, 65536);
    reloaded.elements.get("cfg-ctx").value = "";
    reloaded.modal.saveSettingsFromModal();
    assert.equal(reloaded.settings.getSettings().ctxLimit, null);
});
