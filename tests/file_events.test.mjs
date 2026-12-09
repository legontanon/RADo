import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

class Element {
    constructor() {
        this.children = [];
        this.style = {};
        this.value = "";
        this.textContent = "";
        this.listeners = {};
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
    }
    set innerHTML(value) { this.children = []; this.html = value; }
    appendChild(child) { this.children.push(child); return child; }
    append(...children) { this.children.push(...children); }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    setAttribute() {}
    remove() {}
    focus() {}
}

async function setup() {
    const elements = new Map();
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, new Element());
            return elements.get(id);
        },
        createElement: (tag) => {
            const element = new Element();
            if (tag === "iframe") element.contentWindow = { postMessage() {} };
            return element;
        },
        body: { appendChild(iframe) { document.iframe = iframe; } }
    };
    let text = "original";
    let lists = 0;
    let synced = 0;
    let messageListener;
    const window = {
        addEventListener: (_name, listener) => { messageListener = listener; },
        removeEventListener: () => { messageListener = null; }
    };
    const state = { sessions: [], cachedFiles: [] };
    const core = {
        state,
        KEYS: { treeCollapse: "tree", explorerDotFiles: "dots", explorerOpen: "open" },
        log: { storage: { warn() {} }, tools: { error() {} } },
        generateId: () => "sandbox-id",
        createEmptySessionObject: (title) => ({ id: "worker", title, messages: [] }),
        saveSessions() {},
        readJsonStorage: (key, fallback) => key === "tree"
            ? { "root:chats": true, "root:files": true, "root:windows": true }
            : fallback,
        writeJsonStorage() {},
        formatBytes: String,
        formatShortTime: () => "now",
        isHtmlFileName: () => false,
        isTextFile: () => true,
        isImageFile: () => false,
        bringToFront() {},
        makeWindowDraggable() {},
        getAllFiles: async () => { lists++; return [{ name: "test.txt", size: text.length }]; },
        getAllDirectories: async () => [],
        getFileByName: async (name) => ({ name, size: text.length, type: "text/plain", blob: { text: async () => text } }),
        writeTextFileToDB: async (name, content) => { text = content; return { name, size: text.length }; },
        sedFileInDB: async (name, _ops, dry) => ({ name, dry_run: dry, changed: true, ops_applied: 1, diff: "", size: 1 }),
    };
    const paths = ["events.js", "explorer.js", "file_peek.js", "tools/files.js", "tools/chat.js", "tools/sandbox.js"];
    const sources = new Map();
    for (const path of paths) sources.set(path, await readFile(new URL(`../public/${path}`, import.meta.url), "utf8"));
    const context = vm.createContext({
        document, window, setTimeout, clearTimeout, URL, console,
        localStorage: { getItem: () => null, setItem() {} }
    });
    const real = new Map([...sources].map(([path, source]) => [path, new vm.SourceTextModule(source, { context, identifier: path })]));
    const stubs = new Map();
    const available = {
        ...Object.fromEntries(["storage", "logger", "util", "api", "settings", "files_db", "state", "window_drag"]
            .map((name) => [`${name}.js`, core])),
        "markdown.js": { renderMarkdown: (s) => s, isMarkdownFileName: () => false },
        "tools/window.js": {}
    };
    const linker = (specifier, from) => {
        const path = new URL(specifier, `https://local/${from.identifier}`).pathname.slice(1);
        if (real.has(path)) return real.get(path);
        if (stubs.has(path)) return stubs.get(path);
        const values = available[path];
        assert.ok(values, `Unexpected import ${path}`);
        const names = new Set(Object.keys(values));
        for (const [sourcePath, source] of sources) {
            for (const match of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/g)) {
                if (new URL(match[2], `https://local/${sourcePath}`).pathname.slice(1) === path) {
                    for (const name of match[1].split(",")) names.add(name.trim().split(/\s+as\s+/)[0]);
                }
            }
        }
        const stub = new vm.SyntheticModule([...names], function () {
            for (const name of names) this.setExport(name, values[name] ?? (() => {}));
        }, { context });
        stubs.set(path, stub);
        return stub;
    };
    const root = new vm.SourceTextModule(`
        export * as events from "./events.js";
        export * as explorer from "./explorer.js";
        export * as peek from "./file_peek.js";
        export * as files from "./tools/files.js";
        export * as chat from "./tools/chat.js";
        export * as sandbox from "./tools/sandbox.js";
    `, { context, identifier: "root.js" });
    await root.link(linker);
    await root.evaluate();
    const { events, explorer, peek, files, chat, sandbox } = root.namespace;
    explorer.initExplorer({ onFilesSynced: () => synced++ });
    peek.initFilePeek({});
    return {
        events, explorer, peek, files: files.handlers, chat: chat.handlers, sandbox,
        elements, state, getLists: () => lists, getSynced: () => synced,
        sendSandboxMessage: (data) => messageListener({ source: document.iframe.contentWindow, data })
    };
}

test("file tools refresh the explorer and notify Peek without overwriting an edit", async () => {
    const { events, files, peek, elements, state, getLists, getSynced } = await setup();
    await peek.openFilePeek("test.txt", { edit: true });
    elements.get("peek-editor").value = "unsaved edit";
    await events.emit("files:changed", { names: ["other.txt"] });
    assert.doesNotMatch(elements.get("peek-status").textContent, /changed/);
    const previousLists = getLists();
    await files.write_user_file({ name: "test.txt", content: "external change" });
    assert.equal(getLists(), previousLists + 1);
    assert.equal(getSynced(), 2);
    assert.equal(state.cachedFiles[0].name, "test.txt");
    assert.equal(elements.get("peek-editor").value, "unsaved edit");
    assert.match(elements.get("peek-status").textContent, /changed/);

    await files.sed_user_file({ name: "test.txt", ops: [] });
    assert.equal(getLists(), previousLists + 1);
    await files.sed_user_file({ name: "test.txt", ops: [], dry_run: false });
    assert.equal(getLists(), previousLists + 2);

    await elements.get("btn-peek-save").listeners.click();
    assert.equal(getLists(), previousLists + 3);
    assert.match(elements.get("peek-status").textContent, /^Saved/);
});

test("event subscribers are awaited, failures surface, and unsubscribe is safe", async () => {
    const { events } = await setup();
    const seen = [];
    const off = events.on("test", async () => { await Promise.resolve(); seen.push("async"); });
    events.on("test", () => { seen.push("second"); });
    await events.emit("test");
    assert.deepEqual(seen, ["second", "async"]);
    off();
    off();
    await events.emit("test");
    assert.deepEqual(seen, ["second", "async", "second"]);
    events.on("failure", () => { throw new Error("refresh failed"); });
    await assert.rejects(events.emit("failure"), /refresh failed/);
});

test("delegated chat emits an explorer update and awaits the injected agent loop", async () => {
    const { chat, events, state } = await setup();
    let changed = 0;
    events.on("chats:changed", () => { changed++; });
    const signal = new AbortController().signal;
    const result = await chat.create_chat({ title: "Worker", initial_message: "hello" }, {
        depth: 1, sessionId: "parent", signal,
        runAgentLoop: async (worker, message, options) => {
            assert.equal(changed, 1);
            assert.equal(worker.parentId, "parent");
            assert.equal(message, "hello");
            assert.equal(options.depth, 2);
            assert.equal(options.signal, signal);
            return "finished";
        }
    });
    assert.equal(JSON.parse(result).reply, "finished");
    assert.equal(state.sessions.length, 1);
});

test("sandbox mutations notify file views before returning", async () => {
    const { sandbox, sendSandboxMessage, getLists } = await setup();
    const running = sandbox.runJsSandbox("ignored");
    await sendSandboxMessage({
        type: "sbx_fs_req", runId: "sandbox-id", reqId: "1",
        op: "write", payload: { name: "test.txt", content: "sandbox" }
    });

    test("sandbox reports notification failures rather than silently succeeding", async () => {
        const { events, sandbox, sendSandboxMessage } = await setup();
        events.on("files:changed", () => { throw new Error("refresh failed"); });
        const running = sandbox.runJsSandbox("ignored");
        await sendSandboxMessage({
            type: "sbx_fs_req", runId: "sandbox-id", reqId: "1",
            op: "write", payload: { name: "test.txt", content: "sandbox" }
        });
        await sendSandboxMessage({ type: "sbx_done", runId: "sandbox-id", result: "ok", logs: [] });
        const result = await running;
        assert.equal(result.success, false);
        assert.match(result.error, /refresh failed/);
    });
    await sendSandboxMessage({ type: "sbx_done", runId: "sandbox-id", result: "ok", logs: [] });
    assert.equal((await running).success, true);
    assert.equal(getLists(), 1);
});
