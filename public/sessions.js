// Session actions (create, switch, duplicate, delete, fork, compact, undo) and the context meter.
import { generateId, wholeLinePreview } from "./util.js";
import { getSettings } from "./settings.js";
import { state, createEmptySessionObject, saveSessions, getActiveSession } from "./state.js";
import { getSystemPrompt } from "./tool_registry.js";
import { renderExplorerTree } from "./explorer.js";
import { renderActiveSessionChat, appendSystemMessage } from "./chat_view.js";
import { setBusyState, focusPrompt, restorePromptIfEmpty } from "./composer.js";
import { fromLlamaExport, pickAndReadJson } from "./llama_export.js";
import { runningSessions, generationNotices } from "./run_state.js";

const ctxMeter = document.getElementById("ctx-meter");

export function renameSession(sess, title) {
    sess.title = title;
    sess.customTitle = true;
    saveSessions();
}

export function createNewSession() {
    const s = createEmptySessionObject("New Chat");
    state.sessions.unshift(s);
    state.activeSessionId = s.id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
    focusPrompt();
}

export function switchToSession(id) {
    if (id === state.activeSessionId) return;
    if (!state.sessions.some((s) => s.id === id)) return;
    state.activeSessionId = id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
    focusPrompt();
}

export function duplicateSession(sess) {
    if (runningSessions.has(sess.id)) {
        appendSystemMessage("Cannot duplicate a chat while it is running.", true);
        return;
    }
    const now = Date.now();
    const copy = {
        ...JSON.parse(JSON.stringify(sess)),
        id: generateId("sess"),
        title: `${(sess.title || "Chat").replace(/\s*\(copy\)$/i, "")} (copy)`,
        customTitle: true,
        parentId: sess.id,
        createdAt: now,
        updatedAt: now
    };
    state.sessions.unshift(copy);
    state.activeSessionId = copy.id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
}

export function deleteSession(id) {
    // The server stops a running chat when it is deleted.
    generationNotices.delete(id);
    state.sessions = state.sessions.filter((s) => s.id !== id);
    if (!state.sessions.length) {
        state.sessions.push(createEmptySessionObject("New Chat"));
    }
    if (state.activeSessionId === id) {
        state.activeSessionId = state.sessions[0].id;
        state.lastExactTokens = null;
    }
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
}

export function clearActiveSession() {
    const sess = getActiveSession();
    if (runningSessions.has(sess.id)) {
        appendSystemMessage("Stop the chat before clearing it.", true);
        return;
    }
    generationNotices.delete(sess.id);
    sess.messages = [];
    sess.updatedAt = Date.now();
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
}

export function exportSessionJson(sess) {
    const blob = new Blob([JSON.stringify(sess, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(sess.title || sess.id).replace(/[^a-zA-Z0-9_-]+/g, "_")}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function importLlamaChats() {
    try {
        const data = await pickAndReadJson();
        if (!data) return;
        const imported = fromLlamaExport(data);
        state.sessions.unshift(...imported);
        state.activeSessionId = imported[0].id;
        state.lastExactTokens = null;
        saveSessions();
        renderExplorerTree();
        renderActiveSessionChat();
        updateContextMeter();
        appendSystemMessage(`Imported ${imported.length} chat${imported.length === 1 ? "" : "s"} from a llama.cpp export.`);
    } catch (err) {
        appendSystemMessage(`Import failed: ${err.message}`, true);
    }
}

function estimateSessionTokens(sess) {
    let chars = getSystemPrompt(getSettings().systemMessage).length + (sess.systemPrompt?.length || 0) + 1200;
    for (const m of sess.messages) {
        if (typeof m.content === "string") chars += m.content.length;
        if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
    }
    return Math.round(chars / 3.6);
}

export function updateContextMeter(exactTokens = null) {
    if (typeof exactTokens === "number" && exactTokens > 0) {
        state.lastExactTokens = exactTokens;
    }
    const cfg = getSettings();
    const sess = getActiveSession();
    const used = state.lastExactTokens ?? estimateSessionTokens(sess);
    const prefix = state.lastExactTokens ? "ctx " : "ctx ~";
    ctxMeter.textContent = `${prefix}${used.toLocaleString()}`;
    ctxMeter.classList.remove("warn", "crit");
    if (cfg.ctxLimit !== null) {
        const pct = used / cfg.ctxLimit;
        ctxMeter.textContent += ` / ${Math.round(cfg.ctxLimit / 1024)}k`;
        if (pct >= 0.88) ctxMeter.classList.add("crit");
        else if (pct >= 0.70) ctxMeter.classList.add("warn");
    }
}

export function compactActiveSession() {
    const sess = getActiveSession();
    if (runningSessions.has(sess.id)) return;
    let savedChars = 0;

    const tcMetaById = new Map();
    for (const m of sess.messages) {
        if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) {
                let argSummary = "";
                try {
                    const parsed = JSON.parse(tc.function?.arguments || "{}");
                    const pick = {};
                    for (const k of ["name", "file", "old_name", "new_name", "start_line", "end_line", "offset", "url", "query"]) {
                        if (parsed[k] !== undefined) pick[k] = parsed[k];
                    }
                    argSummary = Object.keys(pick).length ? JSON.stringify(pick) : "";
                } catch {}
                tcMetaById.set(tc.id, { name: tc.function?.name || "tool", args: argSummary });
            }
        }
    }

    for (const m of sess.messages) {
        if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) {
                const fn = tc.function?.name;
                if ((fn === "write_user_file" || fn === "append_user_file" || fn === "show_in_window") &&
                    typeof tc.function.arguments === "string" &&
                    tc.function.arguments.length > 600) {
                    let summary = "";
                    try {
                        const parsed = JSON.parse(tc.function.arguments);
                        summary = JSON.stringify({
                            name: parsed.name || parsed.file || undefined,
                            title: parsed.title || undefined,
                            compacted_by_user: true,
                            omitted_chars: tc.function.arguments.length
                        });
                    } catch {
                        summary = JSON.stringify({ compacted_by_user: true, omitted_chars: tc.function.arguments.length });
                    }
                    savedChars += tc.function.arguments.length - summary.length;
                    tc.function.arguments = summary;
                }
            }
        } else if (m.role === "tool" && typeof m.content === "string" && m.content.length > 1000 && !m.content.startsWith("[COMPACTED BY USER")) {
            const info = tcMetaById.get(m.tool_call_id);
            const label = info ? `tool=${info.name}${info.args ? " args=" + info.args : ""}` : "tool_result";
            const omitted = m.content.length;
            const compacted = `[COMPACTED BY USER: ${label}; ${omitted} chars omitted — do NOT assume omitted content, re-read or use execute_js fs.read()]\nFirst lines: ${wholeLinePreview(m.content, 300)}`;
            savedChars += m.content.length - compacted.length;
            m.content = compacted;
        }
    }

    sess.updatedAt = Date.now();
    state.lastExactTokens = null;
    saveSessions();
    renderActiveSessionChat();
    updateContextMeter();

    if (savedChars > 0) {
        appendSystemMessage(`Compacted session history (freed ~${Math.round(savedChars / 3.6)} tokens). Workspace files are untouched.`);
    } else {
        appendSystemMessage("Session is already compact.");
    }
}

export function undoLastUserTurn() {
    const sess = getActiveSession();
    if (runningSessions.has(sess.id)) return;
    let lastUserIdx = -1;
    for (let i = sess.messages.length - 1; i >= 0; i--) {
        if (sess.messages[i].role === "user") {
            lastUserIdx = i;
            break;
        }
    }
    if (lastUserIdx === -1) return;
    const removed = sess.messages.splice(lastUserIdx);
    const lastPrompt = removed[0]?.content || "";
    sess.updatedAt = Date.now();
    state.lastExactTokens = null;
    saveSessions();
    renderActiveSessionChat();
    updateContextMeter();
    restorePromptIfEmpty(lastPrompt);
}

export function forkAtMessage(msgIndex) {
    const sess = getActiveSession();
    if (runningSessions.has(sess.id)) return;
    let endIdx = msgIndex;
    const msg = sess.messages[msgIndex];
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls)) {
        const ids = new Set(msg.tool_calls.map((t) => t.id));
        while (endIdx + 1 < sess.messages.length && sess.messages[endIdx + 1].role === "tool" && ids.has(sess.messages[endIdx + 1].tool_call_id)) {
            endIdx += 1;
        }
    }
    const now = Date.now();
    const forked = {
        id: generateId("sess"),
        title: `${(sess.title || "Chat").replace(/\s*\(fork\)$/i, "")} (fork)`,
        customTitle: true,
        parentId: sess.id,
        systemPrompt: sess.systemPrompt || "",
        createdAt: now,
        updatedAt: now,
        messages: JSON.parse(JSON.stringify(sess.messages.slice(0, endIdx + 1)))
    };
    state.sessions.unshift(forked);
    state.activeSessionId = forked.id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
}

export function duplicateMessageAt(msgIndex) {
    const sess = getActiveSession();
    if (runningSessions.has(sess.id)) return;
    const orig = sess.messages[msgIndex];
    if (!orig) return;
    const clone = JSON.parse(JSON.stringify(orig));
    delete clone._hidden;
    if (clone.role === "assistant" && Array.isArray(clone.tool_calls)) {
        clone.tool_calls.forEach((tc) => { tc.id = generateId("call"); });
    }
    sess.messages.splice(msgIndex + 1, 0, clone);
    sess.updatedAt = Date.now();
    state.lastExactTokens = null;
    saveSessions();
    renderActiveSessionChat();
    updateContextMeter();
}

export function deleteMessageAt(msgIndex) {
    const sess = getActiveSession();
    if (runningSessions.has(sess.id)) return;
    const target = sess.messages[msgIndex];
    if (!target) return;

    const indicesToRemove = new Set([msgIndex]);
    if (target.role === "assistant" && Array.isArray(target.tool_calls)) {
        const ids = new Set(target.tool_calls.map((t) => t.id));
        sess.messages.forEach((m, i) => {
            if (m.role === "tool" && ids.has(m.tool_call_id)) indicesToRemove.add(i);
        });
    } else if (target.role === "tool" && target.tool_call_id) {
        for (let i = msgIndex - 1; i >= 0; i--) {
            const m = sess.messages[i];
            if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
                const remaining = m.tool_calls.filter((tc) => tc.id !== target.tool_call_id);
                if (remaining.length !== m.tool_calls.length) {
                    if (remaining.length === 0 && !m.content) indicesToRemove.add(i);
                    else m.tool_calls = remaining.length ? remaining : undefined;
                    break;
                }
            }
        }
    }

    sess.messages = sess.messages.filter((_, i) => !indicesToRemove.has(i));
    sess.updatedAt = Date.now();
    state.lastExactTokens = null;
    saveSessions();
    renderActiveSessionChat();
    updateContextMeter();
}
