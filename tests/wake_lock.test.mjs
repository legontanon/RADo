import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function makeLock() {
    const listeners = [];
    return {
        released: false,
        addEventListener(type, listener) {
            if (type === "release") listeners.push(listener);
        },
        async release() {
            this.released = true;
            for (const listener of listeners) listener();
        }
    };
}

async function setup({ running = [], request } = {}) {
    const sessions = ["first", "second"].map((id) => ({ id, messages: [] }));
    const state = { sessions, activeSessionId: "first" };
    const runningSessions = new Set();
    const warnings = [];
    const requests = [];
    const listeners = {};
    const document = {
        visibilityState: "visible",
        addEventListener(type, listener) { listeners[type] = listener; }
    };
    const navigator = {
        wakeLock: {
            request(type) {
                assert.equal(type, "screen");
                const result = request ? request() : Promise.resolve(makeLock());
                requests.push(result);
                return result;
            }
        }
    };
    let source;
    class EventSource {
        constructor() { source = this; }
        close() {}
        send(event) { this.onmessage({ data: JSON.stringify(event) }); }
    }
    const logger = { warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args) };
    const modules = {
        "./logger.js": { log: { ui: logger, chat: logger, storage: logger } },
        "./run_state.js": { runningSessions, streamingSessions: new Map(), generationNotices: new Map() },
        "./state.js": {
            state,
            createEmptySessionObject: () => ({ id: "new", messages: [] }),
            getStoredLocalSessions: () => []
        },
        "./chat_api.js": {
            getChatsSnapshot: async () => ({ sessions, running, seq: 0 }),
            getChat: async (id) => ({ session: sessions.find((session) => session.id === id) }),
            chatEventsUrl: () => "/events"
        },
        "./api.js": { apiUrl: (url) => url }
    };
    const paths = ["wake_lock", "chat_sync"];
    const sources = new Map();
    for (const path of paths) {
        sources.set(`./${path}.js`, await readFile(new URL(`../public/${path}.js`, import.meta.url), "utf8"));
    }
    const context = vm.createContext({ document, navigator, EventSource, setTimeout, clearTimeout, console });
    const real = new Map([...sources].map(([name, text]) => [name, new vm.SourceTextModule(text, { context })]));
    const stubs = new Map();
    const linker = (specifier) => {
        if (real.has(specifier)) return real.get(specifier);
        if (stubs.has(specifier)) return stubs.get(specifier);
        const values = modules[specifier] || {};
        const names = new Set(Object.keys(values));
        for (const text of sources.values()) {
            for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/g)) {
                if (match[2] === specifier) {
                    for (const name of match[1].split(",")) names.add(name.trim().split(/\s+as\s+/)[0]);
                }
            }
        }
        const stub = new vm.SyntheticModule([...names], function () {
            for (const name of names) this.setExport(name, values[name] ?? (() => {}));
        }, { context });
        stubs.set(specifier, stub);
        return stub;
    };
    const root = new vm.SourceTextModule(`
        export { initChatSync } from "./chat_sync.js";
        export { updateWakeLock } from "./wake_lock.js";
    `, { context });
    await root.link(linker);
    await root.evaluate();
    await root.namespace.initChatSync();
    await settle();
    return {
        runningSessions, warnings, requests, document, navigator,
        update: root.namespace.updateWakeLock,
        visibility() { listeners.visibilitychange(); },
        send(event) { source.send(event); }
    };
}

test("snapshot and run events hold one lock until the last chat finishes", async () => {
    const app = await setup({ running: ["first"] });
    assert.equal(app.requests.length, 1);
    const lock = await app.requests[0];
    app.send({ type: "run_started", session: "second", seq: 1 });
    await settle();
    app.send({ type: "run_finished", session: "first", seq: 2 });
    await settle();
    assert.equal(app.requests.length, 1);
    assert.equal(lock.released, false);
    app.send({ type: "run_finished", session: "second", seq: 3 });
    await settle();
    assert.equal(lock.released, true);
});

test("visibility changes release and reacquire a lock while processing", async () => {
    const app = await setup({ running: ["first"] });
    const first = await app.requests[0];
    app.document.visibilityState = "hidden";
    app.visibility();
    await settle();
    assert.equal(first.released, true);
    app.document.visibilityState = "visible";
    app.visibility();
    await settle();
    assert.equal(app.requests.length, 2);
    assert.equal((await app.requests[1]).released, false);
});

test("deleting the last running session releases the lock", async () => {
    const app = await setup({ running: ["first"] });
    const lock = await app.requests[0];
    app.send({ type: "session_deleted", session: "first", seq: 1 });
    await settle();
    assert.equal(lock.released, true);
});

test("a pending request is released if processing finishes before it resolves", async () => {
    let resolve;
    const pending = new Promise((done) => { resolve = done; });
    const app = await setup({ running: ["first"], request: () => pending });
    app.send({ type: "run_finished", session: "first", seq: 1 });
    await settle();
    const lock = makeLock();
    resolve(lock);
    await settle();
    assert.equal(lock.released, true);
});

test("a rejected request is retried after a visibility change, without a retry loop", async () => {
    let reject;
    const pending = new Promise((_resolve, fail) => { reject = fail; });
    let calls = 0;
    const app = await setup({
        running: ["first"],
        request: () => ++calls === 1 ? pending : Promise.reject(new Error("denied"))
    });
    app.document.visibilityState = "hidden";
    app.visibility();
    app.document.visibilityState = "visible";
    app.visibility();
    reject(new Error("hidden"));
    await settle();
    assert.equal(app.requests.length, 2);
    assert.equal(app.warnings.length, 2);
});

test("unsupported browsers log a warning without interrupting processing", async () => {
    const app = await setup();
    delete app.navigator.wakeLock;
    app.send({ type: "run_started", session: "first", seq: 1 });
    await settle();
    assert.equal(app.runningSessions.has("first"), true);
    assert.equal(app.warnings.length, 1);
});
