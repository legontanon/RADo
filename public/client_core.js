// client_core.js
// Shared logger, storage helpers, middleman HTTP API client, and session state.

export const LOG_LEVELS = { off: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 };
export const LOG_DOMAINS = ["api", "chat", "tools", "sandbox", "storage", "stage", "ui", "system"];

export const KEYS = {
    settings: "rado_settings_v1",
    memory: "rado_llm_memory_v1",
    sessions: "rado_sessions_v1",
    activeSession: "rado_active_session_v1",
    legacyHistory: "rado_chat_history_v1",
    explorerOpen: "rado_explorer_open_v1",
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

// --- Domain-scoped logger (window.dbg / window.radoLog) ---
const defaultLogConfig = () => ({ defaultLevel: "info", domains: {} });
let logConfig = readJsonStorage(KEYS.logConfig, defaultLogConfig());
if (!logConfig || typeof logConfig !== "object") logConfig = defaultLogConfig();
if (!logConfig.domains || typeof logConfig.domains !== "object") logConfig.domains = {};

function saveLogConfig() {
    writeJsonStorage(KEYS.logConfig, logConfig);
}

function effectiveLevel(domain) {
    const lvl = logConfig.domains[domain] || logConfig.defaultLevel || "info";
    return LOG_LEVELS[lvl] ?? LOG_LEVELS.info;
}

function emitLog(domain, level, args) {
    const lvlNum = LOG_LEVELS[level] ?? LOG_LEVELS.info;
    if (lvlNum === 0 || lvlNum > effectiveLevel(domain)) return;
    const prefix = `[rado:${domain}:${level}]`;
    const fn = level === "error" ? console.error
        : level === "warn" ? console.warn
        : level === "debug" || level === "trace" ? console.debug
        : console.info;
    fn(prefix, ...args);
}

export const log = {};
for (const d of LOG_DOMAINS) {
    log[d] = {
        error: (...a) => emitLog(d, "error", a),
        warn: (...a) => emitLog(d, "warn", a),
        info: (...a) => emitLog(d, "info", a),
        debug: (...a) => emitLog(d, "debug", a),
        trace: (...a) => emitLog(d, "trace", a)
    };
}

export const dbgApi = {
    help() {
        console.info([
            "RADo Console Logger (dbg / radoLog):",
            "  dbg.level('debug')           Set global default level (off|error|warn|info|debug|trace)",
            "  dbg.set('api', 'trace')      Set level for a domain (" + LOG_DOMAINS.join(", ") + ", or '*')",
            "  dbg.solo('api', 'tools')     Mute all except specified domains at debug",
            "  dbg.mute('ui', 'stage')      Mute specific domains",
            "  dbg.status()                 Show current config",
            "  dbg.reset()                  Restore defaults"
        ].join("\n"));
    },
    level(lvl) {
        if (!(lvl in LOG_LEVELS)) return console.warn("Invalid level:", lvl);
        logConfig.defaultLevel = lvl;
        saveLogConfig();
        return this.status();
    },
    set(domain, lvl) {
        if (!(lvl in LOG_LEVELS)) return console.warn("Invalid level:", lvl);
        if (domain === "*") {
            logConfig.defaultLevel = lvl;
            logConfig.domains = {};
        } else {
            logConfig.domains[domain] = lvl;
        }
        saveLogConfig();
        return this.status();
    },
    solo(...domains) {
        logConfig.defaultLevel = "off";
        logConfig.domains = {};
        domains.forEach((d) => { logConfig.domains[d] = "debug"; });
        saveLogConfig();
        return this.status();
    },
    mute(...domains) {
        domains.forEach((d) => { logConfig.domains[d] = "off"; });
        saveLogConfig();
        return this.status();
    },
    status() {
        const out = { defaultLevel: logConfig.defaultLevel, domains: { ...logConfig.domains } };
        console.info("[rado:logger]", out);
        return out;
    },
    reset() {
        logConfig = defaultLogConfig();
        saveLogConfig();
        return this.status();
    }
};

window.dbg = dbgApi;
window.radoLog = dbgApi;

// --- General Utilities ---
export function generateId(prefix = "id") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortTime(ts) {
    if (!ts) return "";
    try {
        return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch {
        return "";
    }
}

export function isHtmlFileName(name) {
    return /\.(html?|xhtml)$/i.test(String(name || ""));
}

export function isImageFile(rec) {
    const t = String(rec?.type || "").toLowerCase();
    const n = String(rec?.name || "").toLowerCase();
    return t.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|ico)$/i.test(n);
}

export function isTextFile(rec) {
    const t = String(rec?.type || "").toLowerCase();
    const n = String(rec?.name || "").toLowerCase();
    if (t.startsWith("text/") || t.includes("json") || t.includes("javascript") || t.includes("xml") || t.includes("svg")) {
        return true;
    }
    return /\.(txt|md|markdown|json|js|mjs|cjs|ts|tsx|jsx|html?|css|scss|py|sh|bash|yaml|yml|toml|ini|cfg|conf|env|log|csv|tsv|sql|xml|svg|c|cpp|h|hpp|rs|go|java)$/i.test(n);
}

// --- Settings & Persistent Memory ---
export function getApiBase() {
    if (location.protocol === "http:" || location.protocol === "https:") {
        return location.origin;
    }
    return "http://127.0.0.1:8080";
}

export function apiUrl(path) {
    return `${getApiBase()}${path.startsWith("/") ? path : "/" + path}`;
}

export function defaultEndpoint() {
    return apiUrl("/v1/chat/completions");
}

export function getSettings() {
    const saved = readJsonStorage(KEYS.settings, {});
    let endpoint = saved.endpoint || defaultEndpoint();
    if (endpoint.startsWith("/") && location.protocol !== "http:" && location.protocol !== "https:") {
        endpoint = apiUrl(endpoint);
    }
    const maxTurns = Number(saved.maxTurns);
    if (saved.maxTurns !== undefined && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) {
        log.storage.warn("Invalid saved chat loop limit; using the default of 40.");
    }
    return {
        endpoint,
        model: saved.model || "local-rado",
        maxTurns: Number.isSafeInteger(maxTurns) && maxTurns >= 1 ? maxTurns : 40,
        ctxLimit: Number.isFinite(Number(saved.ctxLimit)) && Number(saved.ctxLimit) >= 1024
            ? Number(saved.ctxLimit)
            : 32768
    };
}

export function saveSettings(s) {
    writeJsonStorage(KEYS.settings, s);
}

export function getLlmMemory() {
    const mem = readJsonStorage(KEYS.memory, {});
    return mem && typeof mem === "object" && !Array.isArray(mem) ? mem : {};
}

export function saveLlmMemory(mem) {
    writeJsonStorage(KEYS.memory, mem || {});
}

// --- Middleman HTTP Workspace API ---
export async function apiJson(path, options = {}) {
    const headers = { "X-RADo-Client": "1", ...(options.headers || {}) };
    const res = await fetch(apiUrl(path), { ...options, headers });
    const text = await res.text();
    let data = {};
    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        data = { error: text || `HTTP ${res.status}` };
    }
    if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status} ${res.statusText}`);
    }
    return data;
}

export async function getAllFiles() {
    const data = await apiJson("/api/files");
    return Array.isArray(data.files) ? data.files : [];
}

export async function getAllDirectories() {
    const data = await apiJson("/api/files/directories");
    return Array.isArray(data.directories) ? data.directories : [];
}

// EventSource reconnects automatically after errors, so this only needs to be opened once.
export function watchWorkspaceFiles(onChange) {
    const source = new EventSource(apiUrl("/api/files/events"));
    source.addEventListener("files", () => onChange());
    return source;
}

export async function getFileByName(name) {
    const res = await fetch(apiUrl(`/api/files/raw?name=${encodeURIComponent(name)}`));
    if (res.status === 404) return null;
    if (!res.ok) {
        const msg = await res.text().catch(() => res.statusText);
        throw new Error(`Failed reading "${name}": ${msg}`);
    }
    const blob = await res.blob();
    return {
        name,
        size: blob.size,
        type: res.headers.get("Content-Type") || blob.type || "application/octet-stream",
        blob
    };
}

export async function readFileSliceFromDB(name, offset = 0, maxChars = 24000, startLine = null, endLine = null) {
    const params = new URLSearchParams({ name: String(name) });
    if (Number.isInteger(startLine) || Number.isInteger(endLine)) {
        if (Number.isInteger(startLine)) params.set("start_line", String(startLine));
        if (Number.isInteger(endLine)) params.set("end_line", String(endLine));
        if (Number.isFinite(Number(maxChars))) params.set("max_chars", String(maxChars));
    } else {
        params.set("offset", String(Math.max(0, Number(offset) || 0)));
        params.set("max_chars", String(Math.max(100, Number(maxChars) || 24000)));
    }
    return await apiJson(`/api/files/read?${params.toString()}`);
}

export async function saveFileToDB(file) {
    const record = await apiJson(`/api/files/upload?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file
    });
    log.storage.debug("Uploaded file", record.name, record.size);
    return record;
}

export async function writeTextFileToDB(name, content, type) {
    const record = await apiJson("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, content, type })
    });
    log.storage.debug("Wrote text file", record.name, record.size);
    return record;
}

export async function createDirectoryInDB(name) {
    return await apiJson("/api/files/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
    });
}

export async function patchFileInDB(name, find, replace, replaceAll = false) {
    return await apiJson("/api/files/patch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, find, replace, replace_all: Boolean(replaceAll) })
    });
}

export async function sedFileInDB(name, ops, dryRun = true) {
    return await apiJson("/api/files/sed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, ops, dry_run: Boolean(dryRun) })
    });
}

export async function appendFileInDB(name, content) {
    return await apiJson("/api/files/append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, content })
    });
}

export async function renameFileInDB(oldName, newName) {
    return await apiJson("/api/files/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ old_name: oldName, new_name: newName })
    });
}

export async function deleteFileFromDB(name) {
    return await apiJson("/api/files/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
    });
}

export async function backupFileInDB(name, label = "") {
    return await apiJson("/api/files/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, label })
    });
}

// --- Shared Session & Window State ---
export function createEmptySessionObject(title = "New Chat") {
    const now = Date.now();
    return {
        id: generateId("sess"),
        title,
        customTitle: false,
        parentId: null,
        systemPrompt: "",
        createdAt: now,
        updatedAt: now,
        messages: []
    };
}

export function deriveSessionTitle(text) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return "New Chat";
    return clean.length > 38 ? clean.slice(0, 38) + "…" : clean;
}

let initialSessions = readJsonStorage(KEYS.sessions, null);
if (!Array.isArray(initialSessions) || initialSessions.length === 0) {
    const legacy = readJsonStorage(KEYS.legacyHistory, []);
    const first = createEmptySessionObject("New Chat");
    if (Array.isArray(legacy) && legacy.length) {
        first.messages = legacy;
        const firstUser = legacy.find((m) => m.role === "user" && m.content);
        if (firstUser) first.title = deriveSessionTitle(firstUser.content);
    }
    initialSessions = [first];
}

let initialActiveId = localStorage.getItem(KEYS.activeSession) || initialSessions[0].id;
if (!initialSessions.some((s) => s.id === initialActiveId)) {
    initialActiveId = initialSessions[0].id;
}

export const state = {
    sessions: initialSessions,
    activeSessionId: initialActiveId,
    cachedFiles: [],
    middlemanOffline: false,
    activeController: null,
    generationSessionId: null,
    lastExactTokens: null,
    stageUpdatedInTurn: false,
    zCounter: 45
};

export function saveSessions() {
    writeJsonStorage(KEYS.sessions, state.sessions);
    localStorage.setItem(KEYS.activeSession, state.activeSessionId);
}

export function getActiveSession() {
    let s = state.sessions.find((x) => x.id === state.activeSessionId);
    if (!s) {
        s = state.sessions[0] || createEmptySessionObject("New Chat");
        if (!state.sessions.length) state.sessions.push(s);
        state.activeSessionId = s.id;
        saveSessions();
    }
    return s;
}

export function bringToFront(el) {
    state.zCounter += 1;
    el.style.zIndex = String(state.zCounter);
}

export function makeWindowDraggable(winEl, handleEl) {
    let dragging = false;
    let startX = 0, startY = 0, origL = 0, origT = 0;

    handleEl.addEventListener("mousedown", (e) => {
        if (e.target.closest("button")) return;
        dragging = true;
        bringToFront(winEl);
        const rect = winEl.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origL = rect.left;
        origT = rect.top;
        e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        const nx = Math.max(0, Math.min(window.innerWidth - 120, origL + (e.clientX - startX)));
        const ny = Math.max(0, Math.min(window.innerHeight - 60, origT + (e.clientY - startY)));
        winEl.style.left = `${nx}px`;
        winEl.style.top = `${ny}px`;
    });

    window.addEventListener("mouseup", () => {
        dragging = false;
    });

    winEl.addEventListener("mousedown", () => bringToFront(winEl));
}
