import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

class Element {
    constructor() {
        this.children = [];
        this.style = {};
        this.classes = new Set();
        this.classList = {
            add: (...names) => names.forEach((name) => this.classes.add(name)),
            remove: (...names) => names.forEach((name) => this.classes.delete(name)),
            contains: (name) => this.classes.has(name),
            toggle: (name, force) => {
                if (force ?? !this.classes.has(name)) this.classes.add(name);
                else this.classes.delete(name);
            }
        };
        this.value = "";
        this.listeners = new Map();
    }
    set innerHTML(value) { this.children = []; this.html = value; }
    get innerHTML() { return this.html || ""; }
    appendChild(child) {
        this.children.push(child);
        if (typeof child === "object") child.parent = this;
        return child;
    }
    append(...children) { children.forEach((child) => this.appendChild(child)); }
    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    }
    querySelector() { return null; }
    focus() { this.focusCount = (this.focusCount || 0) + 1; }
    addEventListener(type, handler) {
        const listeners = this.listeners.get(type) || [];
        listeners.push(handler);
        this.listeners.set(type, listeners);
    }
    dispatch(type, event = {}) {
        for (const handler of this.listeners.get(type) || []) handler(event);
    }
}

async function setup(initialSettings = {}) {
    const elements = new Map();
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, new Element());
            return elements.get(id);
        },
        createElement: () => new Element(),
        createTextNode(data) { return { data, appendData(text) { this.data += text; } }; }
    };
    const first = { id: "first", title: "First", customTitle: true, messages: [] };
    const second = { id: "second", title: "Second", customTitle: true, messages: [] };
    const state = {
        sessions: [first, second], activeSessionId: first.id, activeController: null,
        generationSessionId: null, lastExactTokens: null, cachedFiles: []
    };
    let nextId = 0;
    let saved;
    let settings = { endpoint: "/v1/chat/completions", model: "test", ctxLimit: 32768, maxTurns: 40, maxToolOutput: 16000, maxTokens: 0, sampling: {}, ...initialSettings };
    const requests = [];
    const handlers = new Map();
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const core = {
        KEYS: { hiddenKinds: "hidden" },
        log: { chat: logger, api: logger, tools: logger, system: logger },
        state,
        readJsonStorage: (_key, fallback) => fallback,
        writeJsonStorage() {},
        generateId: () => `new-${++nextId}`,
        createEmptySessionObject: (title) => ({ id: `new-${++nextId}`, title, messages: [] }),
        deriveSessionTitle: (text) => text,
        saveSessions: () => { saved = JSON.parse(JSON.stringify(state.sessions)); },
        getActiveSession: () => state.sessions.find((session) => session.id === state.activeSessionId),
        getSettings: () => settings,
        saveSettings: (value) => { settings = value; },
        SAMPLER_FIELDS: ["temperature", "presence_penalty", "repeat_penalty", "dry_allowed_length"]
    };
    const modules = {
        ...Object.fromEntries(["storage", "logger", "util", "api", "settings", "files_db", "state", "window_drag"]
            .map((name) => [`./${name}.js`, core])),
        "./markdown.js": { renderMarkdown: (text) => text },
        "./llm_stream.js": {
            callLlmStream: (_messages, options) => new Promise((resolve, reject) => {
                const request = { ...options, resolve, reject };
                requests.push(request);
                options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
            })
        },
        "./tool_registry.js": {
            getTools: () => [], getSystemPrompt: () => "", getToolHandler: (name) => handlers.get(name)
        },
        "./explorer.js": { renderExplorerTree() {} }
    };
    // The extracted UI modules run for real; everything else imported by them is a stub.
    const realNames = ["events", "run_state", "chat_view", "composer", "sessions", "agent_loop", "settings_modal"];
    const sources = new Map();
    for (const name of realNames) {
        sources.set(`./${name}.js`, await readFile(new URL(`../public/${name}.js`, import.meta.url), "utf8"));
    }
    const context = vm.createContext({ document, window: { addEventListener() {} }, AbortController, DOMException, console, setTimeout });
    const real = new Map();
    for (const [specifier, source] of sources) real.set(specifier, new vm.SourceTextModule(source, { context }));
    const stubs = new Map();
    const stubFor = (specifier) => {
        if (stubs.has(specifier)) return stubs.get(specifier);
        const values = modules[specifier] || {};
        const requested = new Set(Object.keys(values));
        const importPattern = new RegExp(`import\\s*\\{([^}]+)\\}\\s*from\\s*"${specifier.replaceAll(".", "\\.")}"`, "g");
        for (const source of sources.values()) {
            for (const match of source.matchAll(importPattern)) {
                for (const name of match[1].split(",")) requested.add(name.trim().split(/\s+as\s+/)[0]);
            }
        }
        const stub = new vm.SyntheticModule([...requested], function () {
            for (const name of requested) this.setExport(name, values[name] ?? (() => {}));
        }, { context });
        stubs.set(specifier, stub);
        return stub;
    };
    const linker = async (specifier) => real.get(specifier) || stubFor(specifier);
    const app = {};
    for (const module of real.values()) {
        await module.link(linker);
        await module.evaluate();
        Object.assign(app, module.namespace);
    }
    return { app, state, first, second, elements, requests, handlers, getSaved: () => saved, getSettings: () => settings };
}

const response = (content) => ({ content, reasoning: "", toolCalls: [], usage: null });

test("switching away and back preserves the running stream and saves it to its original chat", async () => {
    const { app, state, first, second, elements, requests, getSaved } = await setup();
    const running = app.processUserMessage("hello");
    const request = requests[0];
    request.onDelta({ content: "partial" });
    app.switchToSession(second.id);
    assert.equal(request.signal.aborted, false);
    assert.equal(elements.get("btn-send").disabled, true);
    assert.equal(elements.get("btn-send").textContent, "Busy");
    assert.equal(elements.get("btn-stop").classList.contains("hidden"), true);
    await app.processUserMessage("should not send");
    assert.equal(requests.length, 1);
    assert.equal(second.messages.length, 0);
    request.onDelta({ content: " reply" });
    app.switchToSession(first.id);
    assert.equal(app.streamingSessions.get(first.id).content, "partial reply");
    const card = app.streamingSessions.get(first.id).ui.card;
    assert.equal(card.children.at(-1).children[0].data, "partial reply");
    assert.equal(elements.get("btn-stop").classList.contains("hidden"), false);
    app.switchToSession(second.id);
    request.resolve(response("partial reply"));
    await running;
    assert.equal(state.activeSessionId, second.id);
    assert.equal(elements.get("btn-send").disabled, false);
    assert.equal(first.messages.at(-1).content, "partial reply");
    assert.equal(second.messages.length, 0);
    assert.equal(getSaved().find((s) => s.id === first.id).messages.at(-1).content, "partial reply");
});

test("a delegated chat can be browsed without interrupting its parent", async () => {
    const { app, first, second, requests, handlers, state } = await setup();
    handlers.set("delegate", async (_args, ctx) => ctx.runAgentLoop(second, "worker", {
        depth: 1, signal: ctx.signal
    }));
    const running = app.processUserMessage("hello");
    requests[0].resolve({
        ...response(""),
        toolCalls: [{ id: "call-1", function: { name: "delegate", arguments: "{}" } }]
    });
    await new Promise(setImmediate);
    assert.equal(requests.length, 2);
    app.switchToSession(second.id);
    requests[1].onDelta({ content: "worker reply" });
    assert.equal(app.streamingSessions.get(second.id).ui.card.children.at(-1).children[0].data, "worker reply");
    app.deleteSession(second.id);
    assert.equal(state.sessions.includes(second), true);
    requests[1].resolve(response("worker reply"));
    await new Promise(setImmediate);
    assert.equal(requests.length, 3);
    app.switchToSession(first.id);
    requests[2].resolve(response("parent reply"));
    await running;
    assert.equal(second.messages.at(-1).content, "worker reply");
    assert.equal(first.messages.at(-1).content, "parent reply");
});

test("stage updates suppress prompt focus for the current generation only", async () => {
    const { app, elements, requests, handlers } = await setup();
    handlers.set("stage", async () => {
        await app.emit("stage:updated");
        return "shown";
    });
    const first = app.processUserMessage("show");
    requests[0].resolve({
        ...response(""),
        toolCalls: [{ id: "stage", function: { name: "stage", arguments: "{}" } }]
    });
    await new Promise(setImmediate);
    requests[1].resolve(response("done"));
    await first;
    assert.equal(elements.get("user-input").focusCount || 0, 0);

    await app.emit("stage:updated");
    const second = app.processUserMessage("next");
    requests[2].resolve(response("done"));
    await second;
    assert.equal(elements.get("user-input").focusCount, 1);
});

test("new and duplicated idle chats do not interrupt a response", async () => {
    const { app, first, second, requests, state } = await setup();
    const running = app.processUserMessage("hello");
    app.createNewSession();
    app.duplicateSession(second);
    assert.equal(requests[0].signal.aborted, false);
    requests[0].resolve(response("done"));
    await running;
    assert.equal(first.messages.at(-1).content, "done");
    assert.notEqual(state.activeSessionId, first.id);
});

test("a running chat cannot be duplicated with an incomplete turn", async () => {
    const { app, first, requests, state } = await setup();
    const running = app.processUserMessage("hello");
    const count = state.sessions.length;
    app.duplicateSession(first);
    assert.equal(state.sessions.length, count);
    assert.equal(requests[0].signal.aborted, false);
    requests[0].resolve(response("done"));
    await running;
});

test("background errors belong to the originating chat", async () => {
    const { app, first, second, requests } = await setup();
    const running = app.processUserMessage("hello");
    app.switchToSession(second.id);
    requests[0].reject(new Error("network failure"));
    await running;
    assert.match(app.generationNotices.get(first.id).text, /network failure/);
    assert.equal(app.generationNotices.has(second.id), false);
    app.switchToSession(first.id);
});

test("deleting the running chat while viewing another aborts it without reporting there", async () => {
    const { app, first, second, requests, state } = await setup();
    const running = app.processUserMessage("hello");
    app.switchToSession(second.id);
    app.deleteSession(first.id);
    assert.equal(requests[0].signal.aborted, true);
    await running;
    assert.equal(state.activeSessionId, second.id);
    assert.equal(app.generationNotices.has(second.id), false);
    assert.equal(app.generationNotices.has(first.id), false);
});

test("settings show and save the loop limit, rejecting invalid values", async () => {
    const { app, elements, getSettings } = await setup({ maxTurns: 7 });
    await app.openSettingsModal();
    assert.equal(elements.get("cfg-max-turns").value, "7");
    for (const invalid of ["", "0", "-1", "1.5", "9007199254740992"]) {
        elements.get("cfg-max-turns").value = invalid;
        app.saveSettingsFromModal();
        assert.match(elements.get("settings-msg").textContent, /positive whole number/);
        assert.equal(getSettings().maxTurns, 7);
    }
    elements.get("cfg-max-turns").value = "2";
    app.saveSettingsFromModal();
    assert.equal(getSettings().maxTurns, 2);
    assert.equal(elements.get("settings-msg").textContent, "Saved.");
});

test("context meter shows usage without a limit or warnings when unset", async () => {
    const { app, elements, getSettings } = await setup({ ctxLimit: 1024 });
    const meter = elements.get("ctx-meter");
    app.updateContextMeter(950);
    assert.equal(meter.textContent, "ctx 950 / 1k");
    assert.equal(meter.classList.contains("crit"), true);
    getSettings().ctxLimit = null;
    app.updateContextMeter();
    assert.equal(meter.textContent, "ctx 950");
    assert.equal(meter.classList.contains("warn"), false);
    assert.equal(meter.classList.contains("crit"), false);
});

test("settings tabs switch panels and support arrow-key navigation", async () => {
    const { app, elements } = await setup();
    app.initSettingsModal();

    const memoryTab = elements.get("settings-tab-memory");
    memoryTab.dispatch("click");
    assert.equal(memoryTab.ariaSelected, "true");
    assert.equal(elements.get("settings-panel-memory").hidden, false);
    assert.equal(elements.get("settings-panel-general").hidden, true);
    assert.equal(elements.get("settings-tab-memory").tabIndex, 0);

    let prevented = false;
    memoryTab.dispatch("keydown", { key: "ArrowLeft", preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(elements.get("settings-tab-files").ariaSelected, "true");
    assert.equal(elements.get("settings-panel-files").hidden, false);
    assert.equal(elements.get("settings-panel-memory").hidden, true);
    assert.equal(elements.get("settings-tab-files").focusCount, 1);
});

test("the configured limit stops the main chat after that many model turns", async () => {
    const { app, first, requests, handlers } = await setup({ maxTurns: 2 });
    handlers.set("noop", async () => "ok");
    const toolResponse = {
        ...response(""),
        toolCalls: [{ id: "call", function: { name: "noop", arguments: "{}" } }]
    };
    const running = app.processUserMessage("hello");
    requests[0].resolve(toolResponse);
    await new Promise(setImmediate);
    requests[1].resolve(toolResponse);
    await running;
    assert.equal(requests.length, 2);
    assert.match(app.generationNotices.get(first.id).text, /Stopped after 2 turns/);
});

test("settings retain the default for existing users and persist a new loop limit", async () => {
    const stored = new Map([["rado_settings_v1", JSON.stringify({ model: "existing" })]]);
    const localStorage = {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value)
    };
    const context = vm.createContext({
        localStorage, window: {}, location: { protocol: "http:", origin: "http://localhost" }, console
    });
    const modules = new Map();
    const load = async (name) => {
        if (!modules.has(name)) {
            const source = await readFile(new URL(`../public/${name}`, import.meta.url), "utf8");
            modules.set(name, new vm.SourceTextModule(source, { context, identifier: name }));
        }
        return modules.get(name);
    };
    const core = await load("settings.js");
    await core.link((specifier) => load(specifier.slice(2)));
    await core.evaluate();
    assert.equal(core.namespace.getSettings().maxTurns, 40);
    core.namespace.saveSettings({ ...core.namespace.getSettings(), maxTurns: 75 });
    assert.equal(core.namespace.getSettings().maxTurns, 75);
});
