// state.js
// Shared chat session state. The server owns chat persistence (see chat_sync.js); saveSessions() only
// records the active chat id locally and tells the sync layer something changed.

import { KEYS, readJsonStorage } from "./storage.js";
import { generateId } from "./util.js";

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

const storedLocalSessions = readJsonStorage(KEYS.sessions, null);
let initialSessions = storedLocalSessions;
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
    lastExactTokens: null
};

// Chats that older versions kept in localStorage; uploaded to the server once, then removed.
export function getStoredLocalSessions() {
    return Array.isArray(storedLocalSessions) ? storedLocalSessions : [];
}

export function clearStoredLocalSessions() {
    localStorage.removeItem(KEYS.sessions);
    localStorage.removeItem(KEYS.legacyHistory);
}

let persistHook = null;

export function setSessionsPersistHook(fn) {
    persistHook = fn;
}

export function saveSessions() {
    localStorage.setItem(KEYS.activeSession, state.activeSessionId);
    persistHook?.();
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
