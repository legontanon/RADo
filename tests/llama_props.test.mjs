import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function setup(fetchProps, initialMemory = {}) {
    const stored = new Map([["rado_llm_memory_v1", JSON.stringify(initialMemory)]]);
    const localStorage = {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value)
    };
    const context = vm.createContext({ localStorage, console });
    const storage = new vm.SourceTextModule(
        await readFile(new URL("../public/storage.js", import.meta.url), "utf8"), { context }
    );
    const api = new vm.SyntheticModule(["apiJson"], function () {
        this.setExport("apiJson", (path) => path === "/api/info" ? { features: {} } : fetchProps(path));
    }, { context });
    const llama = new vm.SourceTextModule(
        await readFile(new URL("../public/tools/llama.js", import.meta.url), "utf8"), { context }
    );
    await llama.link((specifier) => specifier === "../storage.js" ? storage : api);
    await llama.evaluate();
    const registry = new vm.SourceTextModule(
        await readFile(new URL("../public/tool_registry.js", import.meta.url), "utf8"), { context }
    );
    const emptyTools = new vm.SyntheticModule(["schemas", "handlers"], function () {
        this.setExport("schemas", []);
        this.setExport("handlers", {});
    }, { context });
    const logger = new vm.SyntheticModule(["log"], function () {
        this.setExport("log", { api: { warn() {} } });
    }, { context });
    await registry.link((specifier) => {
        if (specifier === "./tools/llama.js") return llama;
        if (specifier === "./api.js") return api;
        if (specifier === "./logger.js") return logger;
        return emptyTools;
    });
    await registry.evaluate();
    return {
        llama: llama.namespace,
        registry: registry.namespace,
        memory: () => JSON.parse(stored.get("rado_llm_memory_v1")),
        setMemory: (value) => stored.set("rado_llm_memory_v1", JSON.stringify(value))
    };
}

test("startup load stores properties without overwriting other memory and the tool reads them", async () => {
    let calls = 0;
    const app = await setup(async (path) => {
        assert.equal(path, "/api/llama/props");
        calls++;
        return { default_generation_settings: { n_ctx: 4096 }, model_path: "model.gguf" };
    }, { note: "keep me", llama_props: { old: true } });
    await assert.rejects(app.llama.handlers.get_llama_props(), /not finished loading/);
    await app.llama.loadLlamaProps();
    await app.registry.loadServerFeatures();
    assert.ok(app.registry.getTools().some((schema) => schema.function.name === "get_llama_props"));
    assert.equal(app.registry.getToolHandler("get_llama_props"), app.llama.handlers.get_llama_props);
    const props = { default_generation_settings: { n_ctx: 4096 }, model_path: "model.gguf" };
    assert.deepEqual(app.memory(), { note: "keep me", llama_props: props });
    assert.deepEqual(JSON.parse(await app.llama.handlers.get_llama_props()), props);
    assert.equal(calls, 1);
});

test("failed startup removes stale properties and the tool reports the error", async () => {
    const app = await setup(async () => { throw new Error("HTTP 502"); }, {
        note: "keep me", llama_props: { stale: true }
    });
    await assert.rejects(app.llama.loadLlamaProps(), /HTTP 502/);
    assert.deepEqual(app.memory(), { note: "keep me" });
    await assert.rejects(app.llama.handlers.get_llama_props(), /HTTP 502/);
});

test("invalid properties and deleted snapshots are reported", async () => {
    const invalid = await setup(async () => []);
    await assert.rejects(invalid.llama.loadLlamaProps(), /Invalid/);
    const app = await setup(async () => ({ model: "test" }));
    await app.llama.loadLlamaProps();
    const storage = app.memory();
    delete storage.llama_props;
    app.setMemory(storage);
    await assert.rejects(app.llama.handlers.get_llama_props(), /missing from persistent memory/);
});
