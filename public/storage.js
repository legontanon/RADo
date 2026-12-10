// storage.js
// localStorage keys and JSON helpers. LLM memory now lives on the server (/api/memory); the
// getLlmMemory/saveLlmMemory object only holds the llama-server properties snapshot and keys not yet migrated.

export const KEYS = {
    settings: "rado_settings_v1",
    memory: "rado_llm_memory_v1",
    sessions: "rado_sessions_v1",
    activeSession: "rado_active_session_v1",
    legacyHistory: "rado_chat_history_v1",
    explorerOpen: "rado_explorer_open_v1",
    explorerWidth: "rado_explorer_width_v1",
    treeCollapse: "rado_tree_collapse_v1",
    explorerDotFiles: "rado_explorer_dot_files_v1",
    logConfig: "rado_log_config_v1",
    hiddenKinds: "rado_hidden_kinds_v1"
};

export function readJsonStorage(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

export function writeJsonStorage(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
        console.error("[storage] localStorage write failed:", err);
    }
}

export function getLlmMemory() {
    const mem = readJsonStorage(KEYS.memory, {});
    return mem && typeof mem === "object" && !Array.isArray(mem) ? mem : {};
}

export function saveLlmMemory(mem) {
    writeJsonStorage(KEYS.memory, mem || {});
}
