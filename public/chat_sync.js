// Keeps the browser's copy of the chats in step with the server, which owns them and runs the agent loop.
// Startup loads a snapshot and attaches to one event stream; after a reload the same stream picks the chats up where they are.
import { log } from "./logger.js";
import { emit } from "./events.js";
import { apiUrl } from "./api.js";
import {
    state, createEmptySessionObject, setSessionsPersistHook, getStoredLocalSessions, clearStoredLocalSessions
} from "./state.js";
import { streamingSessions, runningSessions, generationNotices } from "./run_state.js";
import { updateWakeLock } from "./wake_lock.js";
import { renderActiveSessionChat, renderMessageCard, createStreamingCard, appendSystemMessage } from "./chat_view.js";
import { renderExplorerTree } from "./explorer.js";
import { updateContextMeter } from "./sessions.js";
import { setBusyState, focusPrompt } from "./composer.js";
import { getChatsSnapshot, getChat, saveChat, deleteChat, importChats, chatEventsUrl } from "./chat_api.js";
import { handleToolRequest, cancelTool, takeStageTouched } from "./tool_bridge.js";

const SAVE_DEBOUNCE_MS = 300;
const RECONNECT_MS = 1500;

const synced = new Map(); // session id -> JSON of the copy the server holds
let saveTimer = null;
let saveChain = Promise.resolve();
let source = null;
let reconnectTimer = null;
let lastSeq = 0;
let eventQueue = Promise.resolve();

const activeId = () => state.activeSessionId;
const findSession = (id) => state.sessions.find((s) => s.id === id);

// -----------------------------------------------------------------------------
// Saving local edits (rename, hide, fork, compact, ...)
// -----------------------------------------------------------------------------
async function flushNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    const live = new Set(state.sessions.map((s) => s.id));
    for (const sess of [...state.sessions]) {
        const json = JSON.stringify(sess);
        if (synced.get(sess.id) === json) continue;
        try {
            await saveChat(sess);
            synced.set(sess.id, json);
        } catch (err) {
            log.storage.warn(`Could not save chat ${sess.id}:`, err);
        }
    }
    for (const id of [...synced.keys()]) {
        if (live.has(id)) continue;
        try {
            await deleteChat(id);
            synced.delete(id);
        } catch (err) {
            log.storage.warn(`Could not delete chat ${id}:`, err);
        }
    }
}

export function flushSessions() {
    saveChain = saveChain.then(flushNow, flushNow);
    return saveChain;
}

function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSessions, SAVE_DEBOUNCE_MS);
}

// -----------------------------------------------------------------------------
// Snapshot and per-chat refresh
// -----------------------------------------------------------------------------
function applySnapshot(snap) {
    state.sessions = [...snap.sessions];
    if (!state.sessions.length) state.sessions.push(createEmptySessionObject("New Chat"));
    ensureActiveSession();
    synced.clear();
    for (const s of snap.sessions) synced.set(s.id, JSON.stringify(s));

    runningSessions.clear();
    for (const stream of streamingSessions.values()) stream.ui = null;
    streamingSessions.clear();
    generationNotices.clear();
    for (const id of snap.running) runningSessions.add(id);
    updateWakeLock();
    for (const [id, partial] of Object.entries(snap.partials || {})) {
        streamingSessions.set(id, { content: partial.content || "", reasoning: partial.reasoning || "", ui: null });
    }
    for (const [id, notice] of Object.entries(snap.notices || {})) generationNotices.set(id, notice);
    lastSeq = snap.seq;
}

function refreshAll() {
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
}

async function reloadSnapshot() {
    await flushSessions();
    applySnapshot(await getChatsSnapshot());
}

async function refetch(id) {
    let session;
    try {
        ({ session } = await getChat(id));
    } catch (err) {
        log.chat.warn(`Chat ${id} could not be loaded; dropping it locally.`, err);
        state.sessions = state.sessions.filter((s) => s.id !== id);
        synced.delete(id);
        ensureActiveSession();
        refreshAll();
        return;
    }
    const idx = state.sessions.findIndex((s) => s.id === id);
    const json = JSON.stringify(session);
    synced.set(id, json);
    if (idx !== -1 && JSON.stringify(state.sessions[idx]) === json) return; // already identical; avoid a re-render
    if (idx === -1) state.sessions.unshift(session);
    else state.sessions[idx] = session;
    renderExplorerTree();
    if (id === activeId()) {
        renderActiveSessionChat();
        updateContextMeter();
    }
}

function ensureActiveSession() {
    if (!state.sessions.length) state.sessions.push(createEmptySessionObject("New Chat"));
    if (!findSession(state.activeSessionId)) state.activeSessionId = state.sessions[0].id;
}

// -----------------------------------------------------------------------------
// Server events
// -----------------------------------------------------------------------------
function dropStream(id) {
    const stream = streamingSessions.get(id);
    stream?.ui?.remove();
    streamingSessions.delete(id);
}

function openStream(id) {
    const stream = { content: "", reasoning: "", ui: null };
    streamingSessions.set(id, stream);
    if (id === activeId()) stream.ui = createStreamingCard();
    return stream;
}

async function handleEvent(ev) {
    if (ev.type !== "resync") lastSeq = Math.max(lastSeq, ev.seq);
    const id = ev.session;
    switch (ev.type) {
        case "run_started":
            runningSessions.add(id);
            updateWakeLock();
            if (generationNotices.delete(id) && id === activeId()) renderActiveSessionChat();
            renderExplorerTree();
            setBusyState();
            break;

        case "turn_start":
            dropStream(id);
            openStream(id);
            break;

        case "delta": {
            const stream = streamingSessions.get(id) || openStream(id);
            stream.content += ev.content || "";
            stream.reasoning += ev.reasoning || "";
            stream.ui?.update({ content: ev.content, reasoning: ev.reasoning });
            break;
        }

        case "message": {
            dropStream(id);
            const sess = findSession(id);
            if (!sess || sess.messages.length !== ev.index) {
                await refetch(id);
                break;
            }
            sess.messages.push(ev.message);
            sess.updatedAt = ev.updatedAt;
            if (ev.title && !sess.customTitle) sess.title = ev.title;
            renderExplorerTree();
            if (id === activeId()) {
                renderMessageCard(ev.message, ev.index);
                updateContextMeter();
            }
            break;
        }

        case "usage":
            if (id === activeId()) updateContextMeter(ev.total_tokens);
            break;

        case "notice":
            generationNotices.set(id, { text: ev.text, isError: ev.isError, showRecovery: ev.showRecovery });
            if (id === activeId()) appendSystemMessage(ev.text, ev.isError, ev.showRecovery);
            break;

        case "run_finished":
            runningSessions.delete(id);
            updateWakeLock();
            dropStream(id);
            if (findSession(id)) await refetch(id);
            renderExplorerTree();
            setBusyState();
            if (id === activeId() && !takeStageTouched()) focusPrompt();
            break;

        case "session": {
            const sess = findSession(id);
            if (!sess || sess.updatedAt !== ev.updatedAt) await refetch(id);
            break;
        }

        case "session_deleted":
            if (!findSession(id)) break;
            dropStream(id);
            runningSessions.delete(id);
            updateWakeLock();
            generationNotices.delete(id);
            state.sessions = state.sessions.filter((s) => s.id !== id);
            synced.delete(id);
            ensureActiveSession();
            refreshAll();
            break;

        case "files_changed":
            await emit("files:changed", { names: ev.names, source: "chat" });
            break;

        case "tool_request":
            handleToolRequest(ev);
            break;

        case "tool_cancel":
            cancelTool(ev.call_id);
            break;

        case "resync":
            scheduleReconnect(0);
            break;
    }
}

function connect() {
    source?.close();
    source = new EventSource(apiUrl(chatEventsUrl(lastSeq)));
    source.onmessage = (msg) => {
        let ev;
        try { ev = JSON.parse(msg.data); } catch { return; }
        eventQueue = eventQueue.then(() => handleEvent(ev)).catch((err) => log.chat.error("Chat event failed:", ev?.type, err));
    };
    // The stream died (server restart, network): reload the snapshot and reattach rather than trusting a blind resume.
    source.onerror = () => scheduleReconnect(RECONNECT_MS);
}

function scheduleReconnect(delay) {
    source?.close();
    source = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(async () => {
        try {
            await eventQueue;
            await reloadSnapshot();
            refreshAll();
            connect();
        } catch (err) {
            log.chat.warn("Could not reach the chat server; retrying.", err);
            scheduleReconnect(RECONNECT_MS * 2);
        }
    }, delay);
}

// Uploads chats that older versions kept in localStorage, loads the server's chats and attaches to the event stream.
export async function initChatSync() {
    setSessionsPersistHook(scheduleSave);
    const local = getStoredLocalSessions();
    if (local.length) {
        try {
            await importChats(local);
            clearStoredLocalSessions();
        } catch (err) {
            log.storage.warn("Could not upload the local chats to the server; they stay in localStorage.", err);
        }
    }
    try {
        applySnapshot(await getChatsSnapshot());
        connect();
    } catch (err) {
        log.chat.warn("Could not reach the chat server; retrying.", err);
        appendSystemMessage(`Could not load chats from the server: ${err.message}`, true);
        scheduleReconnect(RECONNECT_MS);
    }
    // A brand-new install has one empty local chat the server has not seen yet.
    flushSessions();
}
