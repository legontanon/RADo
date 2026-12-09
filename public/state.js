// state.js
// Shared chat session state and persistence.

import { KEYS, readJsonStorage, writeJsonStorage } from "./storage.js";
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
    lastExactTokens: null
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
