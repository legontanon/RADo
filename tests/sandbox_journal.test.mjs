import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

// Runs public/tools/sandbox.js with its real iframe script and worker source, standing in for the browser's
// iframe, Worker and postMessage plumbing. Only the /api/journal call is faked.
async function setup(apiJson) {
    let parentListener = null;
    const iframeListeners = [];
    const contentWindow = { postMessage: (data) => iframeListeners.forEach((fn) => fn({ data })) };
    const toParent = (data) => parentListener?.({ source: contentWindow, data });

    class Worker {
        constructor(source) {
            const self = { postMessage: (data) => this.onmessage?.({ data }) };
            vm.runInNewContext(source, { self, console: {}, Map, WeakSet, JSON, Promise, Object, String, Error });
            this.postMessage = (data) => self.onmessage({ data });
        }
        terminate() {}
    }

    function bootIframe(html) {
        const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
        vm.runInNewContext(script, {
            parent: { postMessage: toParent },
            window: { addEventListener: (_type, fn) => iframeListeners.push(fn) },
            Blob: class { constructor(parts) { this.source = parts.join(""); } },
            URL: { createObjectURL: (blob) => blob.source, revokeObjectURL() {} },
            Worker
        });
    }

    const context = vm.createContext({
        document: {
            createElement: () => ({ contentWindow, style: {}, setAttribute() {}, remove() {} }),
            body: { appendChild: (iframe) => bootIframe(iframe.srcdoc) }
        },
        window: {
            addEventListener: (_type, fn) => { parentListener = fn; },
            removeEventListener: () => { parentListener = null; }
        },
        setTimeout, clearTimeout, URLSearchParams
    });
    const stubs = {
        "../logger.js": { log: { tools: { error() {} } } },
        "../api.js": { apiJson },
        "../util.js": { generateId: () => "run1" },
        "../events.js": { emit: async () => {} },
        "../tool_output.js": { capToolOutput: async (text) => text },
        "../files_db.js": Object.fromEntries([
            "getAllFiles", "getFileByName", "saveFileToDB", "writeTextFileToDB", "appendFileInDB",
            "patchFileInDB", "renameFileInDB", "deleteFileFromDB", "backupFileInDB"
        ].map((name) => [name, async () => { throw new Error(`${name} is not part of this test`); }]))
    };
    const source = await readFile(new URL("../public/tools/sandbox.js", import.meta.url), "utf8");
    const module = new vm.SourceTextModule(source, { context });
    await module.link((specifier) => {
        const values = stubs[specifier];
        assert.ok(values, `Unexpected import ${specifier}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [name, value] of Object.entries(values)) this.setExport(name, value);
        }, { context });
    });
    await module.evaluate();
    return module.namespace.handlers;
}

test("journal.read in execute_js fetches /api/journal with the given filters and returns lines", async () => {
    const paths = [];
    const handlers = await setup(async (path) => {
        paths.push(path);
        return { unit: "rado", lines: 2, total_matches: 2, truncated: false, text: "line one CUDA\nline two OOM" };
    });
    const result = await handlers.execute_js({
        code: `const rows = await journal.read({ unit: "rado", lines: 50, since: "1 hour ago", priority: "warning", grep: "CUDA|OOM" });
               return { count: rows.length, last: rows[rows.length - 1] };`
    });
    assert.deepEqual(JSON.parse(result.replace("Result: ", "")), { count: 2, last: "line two OOM" });

    const url = new URL(paths[0], "http://rado");
    assert.equal(url.pathname, "/api/journal");
    assert.deepEqual(Object.fromEntries(url.searchParams),
        { unit: "rado", lines: "50", since: "1 hour ago", priority: "warning", grep: "CUDA|OOM" });
});

test("journal.read defaults to the server's unit, returns [] for no entries, and surfaces a refused unit", async () => {
    const paths = [];
    const handlers = await setup(async (path) => {
        paths.push(path);
        if (path.includes("unit=sshd")) throw new Error("Unit 'sshd' is not allowed. Allowed: llama-server.");
        return { unit: "llama-server", lines: 0, total_matches: 0, truncated: false, text: "" };
    });
    assert.equal(await handlers.execute_js({ code: "return await journal.read();" }), "Result: []");
    assert.equal(paths[0], "/api/journal?");

    const refused = await handlers.execute_js({ code: `return await journal.read("sshd");` });
    assert.match(refused, /^Error: /);
    assert.match(refused, /Unit 'sshd' is not allowed/);
});
