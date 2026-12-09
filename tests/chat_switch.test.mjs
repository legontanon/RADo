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
    focus() {}
    addEventListener() {}
}

async function setup() {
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
        generationSessionId: null, lastExactTokens: null
    };
    let nextId = 0;
    let saved;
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
        getSettings: () => ({ ctxLimit: 32768 })
    };
    const modules = {
        "./client_core.js": core,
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
    const source = (await readFile(new URL("../public/main.js", import.meta.url), "utf8"))
        .replace(/\ninit\(\);\s*$/, "\nexport { processUserMessage, switchToSession, createNewSession, duplicateSession, deleteSession, streamingSessions, generationNotices };\n");
    const context = vm.createContext({ document, AbortController, DOMException, console, setTimeout });
    const app = new vm.SourceTextModule(source, { context });
    await app.link(async (specifier) => {
        const values = modules[specifier] || {};
        const requested = new Set();
        const importPattern = new RegExp(`import\\s*\\{([^}]+)\\}\\s*from\\s*"${specifier.replaceAll(".", "\\.")}"`, "g");
        for (const match of source.matchAll(importPattern)) {
            for (const name of match[1].split(",")) requested.add(name.trim().split(/\s+as\s+/)[0]);
        }
        for (const name of Object.keys(values)) requested.add(name);
        return new vm.SyntheticModule([...requested], function () {
            for (const name of requested) this.setExport(name, values[name] ?? (() => {}));
        }, { context });
    });
    await app.evaluate();
    return { app: app.namespace, state, first, second, elements, requests, handlers, getSaved: () => saved };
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
