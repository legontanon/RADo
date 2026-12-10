// llama-server properties cached in the browser's localStorage at startup.
import { apiJson } from "../api.js";
import { getLlmMemory, saveLlmMemory } from "../storage.js";

export const MEMORY_KEY = "llama_props";
let loadError = "Properties have not finished loading.";

export async function loadLlamaProps() {
    try {
        const props = await apiJson("/api/llama/props");
        if (!props || typeof props !== "object" || Array.isArray(props)) {
            throw new Error("Invalid llama-server /props response.");
        }
        const memory = getLlmMemory();
        memory[MEMORY_KEY] = props;
        saveLlmMemory(memory);
        if (JSON.stringify(getLlmMemory()[MEMORY_KEY]) !== JSON.stringify(props)) {
            throw new Error("Could not save llama-server properties to persistent memory.");
        }
        loadError = null;
    } catch (err) {
        loadError = err?.message || String(err);
        const memory = getLlmMemory();
        delete memory[MEMORY_KEY];
        saveLlmMemory(memory);
        throw new Error(loadError);
    }
}

export const schemas = [{
    type: "function",
    function: {
        name: "get_llama_props",
        description: "Read llama-server properties loaded into persistent memory when RADo started.",
        parameters: { type: "object", properties: {} }
    }
}];

export const handlers = {
    async get_llama_props() {
        if (loadError) throw new Error(`llama-server properties unavailable: ${loadError}`);
        const props = getLlmMemory()[MEMORY_KEY];
        if (!props || typeof props !== "object" || Array.isArray(props)) {
            throw new Error("llama-server properties are missing from persistent memory. Reload RADo to fetch them.");
        }
        return JSON.stringify(props);
    }
};
