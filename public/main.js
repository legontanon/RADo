// Main UI controller, tool registry, SSE streaming client, agentic loop, File Peek, and Explorer tree.
import {
    KEYS,
    log,
    state,
    readJsonStorage,
    writeJsonStorage,
    generateId,
    formatBytes,
    formatShortTime,
    isHtmlFileName,
    getApiBase,
    apiUrl,
    defaultEndpoint,
    getSettings,
    saveSettings,
    getLlmMemory,
    saveLlmMemory,
    getAllFiles,
    watchWorkspaceFiles,
    saveFileToDB,
    writeTextFileToDB,
    renameFileInDB,
    deleteFileFromDB,
    createEmptySessionObject,
    deriveSessionTitle,
    saveSessions,
    getActiveSession,
    bringToFront,
    makeWindowDraggable
} from "./client_core.js";
import { renderMarkdown } from "./markdown.js";
import { initTasksUI } from "./tasks_ui.js";
import { callLlmStream } from "./llm_stream.js";
import { getTools, getSystemPrompt, getToolHandler, loadServerFeatures } from "./tool_registry.js";
import {
    initFilePeek,
    openFilePeek,
    getPeekElements,
    showLiveText
} from "./file_peek.js";
import { initExplorer, renderExplorerTree, syncAllFileViews, startNewEmptyFileFlow } from "./explorer.js";

import * as stageTools from "./tools/window.js";

// =========================================================================
// 1. TOOL EXECUTION
// =========================================================================
async function executeToolCall(toolCall, ctx = {}) {
    const name = toolCall?.function?.name || "";
    const handler = getToolHandler(name);
    if (!handler) return `Error: Unknown tool "${name}".`;

    let args = {};
    try {
        args = toolCall?.function?.arguments ? JSON.parse(toolCall.function.arguments) : {};
    } catch (err) {
        return `Error: Invalid JSON arguments for ${name}: ${err.message}`;
    }

    log.tools.debug(`Calling ${name}`, args);
    try {
        return await handler(args, {
            depth: ctx.depth || 0,
            sessionId: ctx.sessionId || state.activeSessionId,
            signal: ctx.signal,
            syncFiles: syncAllFileViews,
            renderExplorer: renderExplorerTree,
            runAgentLoop,
            markStageUpdated: () => { state.stageUpdatedInTurn = true; }
        });
    } catch (err) {
        log.tools.error(`Tool ${name} failed:`, err);
        return `Error executing ${name}: ${err?.message || String(err)}`;
    }
}

// =========================================================================
// 2. DOM REFERENCES & SESSION ACTIONS
// =========================================================================
const chatArea = document.getElementById("chat-area");
const userInput = document.getElementById("user-input");
const btnSend = document.getElementById("btn-send");
const btnStop = document.getElementById("btn-stop");
const ctxMeter = document.getElementById("ctx-meter");
const fileInput = document.getElementById("file-input");
const chatFilter = document.getElementById("chat-filter");

// Card kinds hidden for every session. Per-message hiding lives on msg._hidden.
const hiddenKinds = new Set(readJsonStorage(KEYS.hiddenKinds, []));
const streamingSessions = new Map();
const runningSessions = new Set();
const generationNotices = new Map();

const stageWindow = document.getElementById("stage-window");
const stageHeader = document.getElementById("stage-header");
const stageTitle = document.getElementById("stage-title");
const stageBody = document.getElementById("stage-body");
const stageStatus = document.getElementById("stage-status");
const stageDims = document.getElementById("stage-dims");

const settingsModal = document.getElementById("settings-modal");
const cfgEndpoint = document.getElementById("cfg-endpoint");
const cfgModel = document.getElementById("cfg-model");
const cfgCtx = document.getElementById("cfg-ctx");
const cfgMaxTurns = document.getElementById("cfg-max-turns");
const settingsMsg = document.getElementById("settings-msg");
const modalFileList = document.getElementById("modal-file-list");
const memoryEditor = document.getElementById("memory-editor");
const memoryMsg = document.getElementById("memory-msg");
const dropOverlay = document.getElementById("drop-overlay");

function insertIntoPrompt(text) {
    userInput.value += (userInput.value && !userInput.value.endsWith(" ") ? " " : "") + text + " ";
    userInput.focus();
}

function renameSession(sess, title) {
    sess.title = title;
    sess.customTitle = true;
    saveSessions();
}

function setBusyState() {
    const busy = Boolean(state.activeController);
    const isGeneratingChat = busy && state.generationSessionId === state.activeSessionId;
    btnSend.classList.toggle("hidden", isGeneratingChat);
    btnStop.classList.toggle("hidden", !isGeneratingChat);
    btnSend.disabled = busy;
    btnSend.textContent = busy && !isGeneratingChat ? "Busy" : "Send";
    btnSend.title = busy && !isGeneratingChat ? "Another chat is generating" : "";
    userInput.disabled = busy;
}

function createNewSession() {
    const s = createEmptySessionObject("New Chat");
    state.sessions.unshift(s);
    state.activeSessionId = s.id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
    userInput.focus();
}

function switchToSession(id) {
    if (id === state.activeSessionId) return;
    if (!state.sessions.some((s) => s.id === id)) return;
    state.activeSessionId = id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
    userInput.focus();
}

function duplicateSession(sess) {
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

function deleteSession(id) {
    if (runningSessions.has(id) && id !== state.generationSessionId) {
        appendSystemMessage("Cannot delete a delegated chat while it is running.", true);
        return;
    }
    if (state.activeController && id === state.generationSessionId) state.activeController.abort();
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

function exportSessionJson(sess) {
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

// =========================================================================
// 4. CONTEXT METER, COMPACT & CHAT RENDERING
// =========================================================================
function estimateSessionTokens(sess) {
    let chars = getSystemPrompt().length + (sess.systemPrompt?.length || 0) + 1200;
    for (const m of sess.messages) {
        if (typeof m.content === "string") chars += m.content.length;
        if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
    }
    return Math.round(chars / 3.6);
}

function updateContextMeter(exactTokens = null) {
    if (typeof exactTokens === "number" && exactTokens > 0) {
        state.lastExactTokens = exactTokens;
    }
    const cfg = getSettings();
    const sess = getActiveSession();
    const used = state.lastExactTokens ?? estimateSessionTokens(sess);
    const prefix = state.lastExactTokens ? "ctx " : "ctx ~";
    const pct = used / cfg.ctxLimit;
    ctxMeter.textContent = `${prefix}${used.toLocaleString()} / ${Math.round(cfg.ctxLimit / 1024)}k`;
    ctxMeter.classList.remove("warn", "crit");
    if (pct >= 0.88) ctxMeter.classList.add("crit");
    else if (pct >= 0.70) ctxMeter.classList.add("warn");
}

function compactActiveSession() {
    if (state.activeController) return;
    const sess = getActiveSession();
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
            const omitted = m.content.length - 300;
            const compacted = `[COMPACTED BY USER: ${label}; ${omitted} chars omitted — do NOT assume omitted content, re-read or use execute_js fs.read()]\n${m.content.slice(0, 300)}…`;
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

function undoLastUserTurn() {
    if (state.activeController) return;
    const sess = getActiveSession();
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
    if (lastPrompt && !userInput.value) {
        userInput.value = lastPrompt;
        userInput.focus();
    }
}

function scrollChatToBottom() {
    chatArea.scrollTop = chatArea.scrollHeight;
}

function renderEmptyState() {
    chatArea.innerHTML = "";
    const div = document.createElement("div");
    div.className = "empty-state";
    div.innerHTML = `
        <h2>RADo Local Workspace</h2>
        <p>Modular frontend &amp; Python middleman: jailed workspace files, network-isolated JS sandbox (<code>fs</code> RPC), Stage window (<code>show_in_window</code> + <code>stage_eval</code>), web tools, and delegated sub-chats.</p>
        <p>Drop files anywhere or start chatting below.</p>
    `;
    chatArea.appendChild(div);
}

function appendSystemMessage(text, isError = false, showRecovery = false) {
    if (!isError && hiddenKinds.has("system")) return;
    const empty = chatArea.querySelector(".empty-state");
    if (empty) empty.remove();

    const card = document.createElement("div");
    card.className = `msg-card ${isError ? "error" : "system"}`;

    const head = document.createElement("div");
    head.className = "msg-header";
    const role = document.createElement("span");
    role.className = "msg-role";
    role.textContent = isError ? "Error" : "System";
    head.appendChild(role);
    card.appendChild(head);

    const body = document.createElement("div");
    body.className = "msg-body";
    body.textContent = text;
    card.appendChild(body);

    if (showRecovery) {
        const bar = document.createElement("div");
        bar.className = "error-recovery";
        const btnC = document.createElement("button");
        btnC.className = "tiny primary";
        btnC.textContent = "Compact Context";
        btnC.onclick = () => compactActiveSession();
        const btnU = document.createElement("button");
        btnU.className = "tiny";
        btnU.textContent = "Undo Last Turn";
        btnU.onclick = () => undoLastUserTurn();
        bar.append(btnC, btnU);
        card.appendChild(bar);
    }

    chatArea.appendChild(card);
    scrollChatToBottom();
}

function forkAtMessage(msgIndex) {
    if (state.activeController) return;
    const sess = getActiveSession();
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

function duplicateMessageAt(msgIndex) {
    if (state.activeController) return;
    const sess = getActiveSession();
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

function deleteMessageAt(msgIndex) {
    if (state.activeController) return;
    const sess = getActiveSession();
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

function createMessageActionButtons(msgIndex) {
    const wrap = document.createElement("div");
    wrap.className = "msg-actions";

    const btnFork = document.createElement("button");
    btnFork.className = "tiny";
    btnFork.textContent = "Fork";
    btnFork.title = "Fork a new session up to this message";
    btnFork.onclick = () => forkAtMessage(msgIndex);

    const btnDup = document.createElement("button");
    btnDup.className = "tiny";
    btnDup.textContent = "Dup";
    btnDup.title = "Duplicate this message";
    btnDup.onclick = () => duplicateMessageAt(msgIndex);

    const btnHide = document.createElement("button");
    btnHide.className = "tiny";
    btnHide.textContent = "◌";
    btnHide.title = "Hide this message's content in the chat view (kept in history)";
    btnHide.onclick = () => toggleMessageHidden(msgIndex);

    const btnDel = document.createElement("button");
    btnDel.className = "tiny danger";
    btnDel.textContent = "×";
    btnDel.title = "Delete this message";
    btnDel.onclick = () => deleteMessageAt(msgIndex);

    wrap.append(btnHide, btnFork, btnDup, btnDel);
    return wrap;
}

function getMessageKind(msg) {
    const isToolCallMsg = msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    return msg.role === "user" ? "user"
        : msg.role === "tool" ? "tool-result"
        : isToolCallMsg ? "tool-call"
        : "assistant";
}

function toggleMessageHidden(msgIndex) {
    const sess = getActiveSession();
    const msg = sess.messages[msgIndex];
    if (!msg) return;
    if (msg._hidden) delete msg._hidden;
    else msg._hidden = true;
    sess.updatedAt = Date.now();
    saveSessions();
    renderActiveSessionChat();
}

function toggleKindHidden(kind) {
    if (hiddenKinds.has(kind)) hiddenKinds.delete(kind);
    else hiddenKinds.add(kind);
    writeJsonStorage(KEYS.hiddenKinds, [...hiddenKinds]);
    syncChatFilterButtons();
    renderActiveSessionChat();
}

function syncChatFilterButtons() {
    chatFilter.querySelectorAll("button[data-kind]").forEach((btn) => {
        const hidden = hiddenKinds.has(btn.dataset.kind);
        btn.classList.toggle("active-toggle", hidden);
        btn.title = hidden ? `Show ${btn.textContent.toLowerCase()} messages` : `Hide ${btn.textContent.toLowerCase()} messages`;
    });
}

function renderMessageCard(msg, msgIndex) {
    const empty = chatArea.querySelector(".empty-state");
    if (empty) empty.remove();

    const kind = getMessageKind(msg);
    const card = document.createElement("div");
    card.className = `msg-card ${kind}`;
    const isToolCallMsg = kind === "tool-call";
    const roleLabel = msg.role === "user" ? "You"
        : msg.role === "tool" ? `Tool Result (${msg._toolName || msg.tool_call_id || "tool"})`
        : isToolCallMsg ? "RADo · Tool Call"
        : "RADo";
    const hidden = Boolean(msg._hidden);
    if (hiddenKinds.has(kind)) return card;

    const appendHeader = (target, label, withActions = true) => {
        const head = document.createElement("div");
        head.className = "msg-header";
        const role = document.createElement("span");
        role.className = "msg-role";
        role.textContent = label;
        head.appendChild(role);
        if (withActions && Number.isInteger(msgIndex)) {
            head.appendChild(createMessageActionButtons(msgIndex));
        }
        target.appendChild(head);
    };

    if (hidden) {
        appendHeader(card, roleLabel);
        card.classList.add("hidden-msg");
        const note = document.createElement("div");
        note.className = "msg-hidden-note";
        note.textContent = "Content hidden";
        card.appendChild(note);
        chatArea.appendChild(card);
        return card;
    }

    if (msg._reasoning && !hiddenKinds.has("reasoning")) {
        const { det, body } = buildReasoningBox(`(${msg._reasoning.length} chars)`);
        body.textContent = msg._reasoning;
        chatArea.appendChild(det);
    }

    const appendContent = (target) => {
        const body = document.createElement("div");
        if (msg.role === "assistant") {
            body.className = "msg-body content-body markdown-body md-msg";
            body.innerHTML = renderMarkdown(msg.content);
        } else {
            body.className = `msg-body${msg.role === "tool" ? " mono" : ""}`;
            body.textContent = msg.content;
        }
        target.appendChild(body);
    };

    const appendToolCalls = (target) => {
        const pre = document.createElement("div");
        pre.className = "msg-body mono";
        pre.textContent = msg.tool_calls.map((tc) => {
            let pretty = tc.function?.arguments || "";
            try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch {}
            return `${tc.function?.name || "tool"}(${pretty})`;
        }).join("\n\n");
        target.appendChild(pre);
    };

    if (isToolCallMsg && msg.content) {
        const responseCard = document.createElement("div");
        responseCard.className = "msg-card assistant";
        if (!hiddenKinds.has("assistant")) {
            appendHeader(responseCard, "RADo", false);
            appendContent(responseCard);
            chatArea.appendChild(responseCard);
        }
        appendHeader(card, "RADo · Tool Call");
        appendToolCalls(card);
        chatArea.appendChild(card);
        return card;
    }

    appendHeader(card, roleLabel);
    if (msg.content) appendContent(card);
    if (isToolCallMsg) appendToolCalls(card);

    chatArea.appendChild(card);
    return card;
}

function renderActiveSessionChat() {
    const sess = getActiveSession();
    for (const stream of streamingSessions.values()) stream.ui = null;
    chatArea.innerHTML = "";
    if (!sess.messages.length) {
        renderEmptyState();
    } else {
        sess.messages.forEach((m, i) => renderMessageCard(m, i));
    }
    const stream = streamingSessions.get(sess.id);
    if (stream) {
        stream.ui = createStreamingCard();
        if (stream.content || stream.reasoning) {
            stream.ui.update({ content: stream.content, reasoning: stream.reasoning });
        }
    }
    const notice = generationNotices.get(sess.id);
    if (notice) appendSystemMessage(notice.text, notice.isError, notice.showRecovery);
    scrollChatToBottom();
}

function buildReasoningBox(statusText) {
    const det = document.createElement("details");
    det.className = "reasoning-card";
    const sum = document.createElement("summary");
    sum.append("Reasoning ");
    const status = document.createElement("span");
    status.className = "reasoning-status";
    status.textContent = statusText;
    sum.appendChild(status);
    const body = document.createElement("div");
    body.className = "reasoning-body";
    det.append(sum, body);
    return { det, sum, status, body };
}

const NEAR_BOTTOM_PX = 24;

function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
}

function createStreamingCard() {
    const empty = chatArea.querySelector(".empty-state");
    if (empty) empty.remove();

    const card = document.createElement("div");
    card.className = "msg-card assistant";

    const head = document.createElement("div");
    head.className = "msg-header";
    const role = document.createElement("span");
    role.className = "msg-role";
    role.textContent = "RADo · streaming…";
    head.appendChild(role);
    card.appendChild(head);

    const { det, sum, status, body: reasoningBody } = buildReasoningBox("(streaming...)");
    det.classList.add("hidden");
    det.open = true;

    const contentBody = document.createElement("div");
    contentBody.className = "msg-body content-body";
    card.appendChild(contentBody);

    // One text node per target for the whole turn; chunks are appended, never re-rendered.
    const reasoningNode = document.createTextNode("");
    reasoningBody.appendChild(reasoningNode);
    const contentNode = document.createTextNode("Thinking…");
    contentBody.appendChild(contentNode);

    let started = false;
    let reasoningDone = false;
    let userToggled = false;
    // click on <summary> is always user-initiated; programmatic `open` changes don't fire it.
    sum.addEventListener("click", () => { userToggled = true; });

    function finishReasoning() {
        if (reasoningDone || det.classList.contains("hidden")) return;
        reasoningDone = true;
        status.textContent = "(done)";
        if (!userToggled) det.open = false;
    }

    chatArea.append(det, card);
    scrollChatToBottom();

    return {
        card,
        update({ content, reasoning }) {
            const chatWasNearBottom = isNearBottom(chatArea);
            if (!started) {
                started = true;
                contentNode.data = "";
            }
            if (reasoning) {
                if (!hiddenKinds.has("reasoning")) det.classList.remove("hidden");
                const stick = isNearBottom(reasoningBody);
                reasoningNode.appendData(reasoning);
                if (stick) reasoningBody.scrollTop = reasoningBody.scrollHeight;
            }
            if (content) {
                finishReasoning();
                contentNode.appendData(content);
            }
            if (chatWasNearBottom) scrollChatToBottom();
        },
        remove() {
            det.remove();
            card.remove();
        }
    };
}

// =========================================================================
// 5. AGENTIC LOOP
// =========================================================================
function buildApiMessages(sess) {
    const sysText = sess.systemPrompt
        ? `${getSystemPrompt()}\n\nDELEGATED WORKER INSTRUCTIONS:\n${sess.systemPrompt}`
        : getSystemPrompt();
    const apiMsgs = [{ role: "system", content: sysText }];
    for (const m of sess.messages) {
        if (m.role === "user") {
            apiMsgs.push({ role: "user", content: m.content });
        } else if (m.role === "assistant") {
            const entry = { role: "assistant", content: m.content || "" };
            if (Array.isArray(m.tool_calls) && m.tool_calls.length) entry.tool_calls = m.tool_calls;
            apiMsgs.push(entry);
        } else if (m.role === "tool") {
            apiMsgs.push({ role: "tool", tool_call_id: m.tool_call_id, content: m.content || "" });
        }
    }
    return apiMsgs;
}

async function runAgentLoop(sess, userText, { depth = 0, maxTurns = 10, signal } = {}) {
    if (runningSessions.has(sess.id)) throw new Error("Chat is already running.");
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (generationNotices.delete(sess.id) && sess.id === state.activeSessionId) renderActiveSessionChat();
    runningSessions.add(sess.id);
    try {
        return await runAgentLoopTurns(sess, userText, { depth, maxTurns, signal });
    } finally {
        runningSessions.delete(sess.id);
    }
}

async function runAgentLoopTurns(sess, userText, { depth, maxTurns, signal }) {
    const userMsg = { role: "user", content: userText };
    sess.messages.push(userMsg);
    if (!sess.customTitle && sess.messages.length === 1) {
        sess.title = deriveSessionTitle(userText);
    }
    sess.updatedAt = Date.now();
    saveSessions();
    renderExplorerTree();

    if (sess.id === state.activeSessionId) {
        renderMessageCard(userMsg, sess.messages.length - 1);
        scrollChatToBottom();
        updateContextMeter();
    }

    let finalReply = "";
    for (let turn = 0; turn < maxTurns; turn++) {
        const apiMessages = buildApiMessages(sess);
        log.chat.debug(`Agent turn ${turn + 1}/${maxTurns}`, { messages: apiMessages.length, lastRole: apiMessages[apiMessages.length - 1]?.role });
        const stream = { content: "", reasoning: "", ui: null };
        streamingSessions.set(sess.id, stream);
        if (sess.id === state.activeSessionId) stream.ui = createStreamingCard();

        let res;
        try {
            res = await callLlmStream(apiMessages, {
                signal,
                tools: getTools(),
                onDelta: (d) => {
                    stream.content += d.content || "";
                    stream.reasoning += d.reasoning || "";
                    stream.ui?.update(d);
                }
            });
        } finally {
            stream.ui?.remove();
            if (streamingSessions.get(sess.id) === stream) streamingSessions.delete(sess.id);
        }

        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (res.usage?.total_tokens && sess.id === state.activeSessionId) {
            updateContextMeter(res.usage.total_tokens);
        }

        const assistantMsg = {
            role: "assistant",
            content: res.content || "",
            _reasoning: res.reasoning || ""
        };
        if (res.toolCalls.length > 0) assistantMsg.tool_calls = res.toolCalls;
        sess.messages.push(assistantMsg);
        sess.updatedAt = Date.now();
        saveSessions();

        if (sess.id === state.activeSessionId) {
            renderMessageCard(assistantMsg, sess.messages.length - 1);
            scrollChatToBottom();
            updateContextMeter();
        }

        if (res.toolCalls.length > 0) {
            for (const tc of res.toolCalls) {
                if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
                const resultText = await executeToolCall(tc, { depth, sessionId: sess.id, signal });
                if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
                const toolMsg = {
                    role: "tool",
                    tool_call_id: tc.id,
                    _toolName: tc.function?.name || "tool",
                    content: String(resultText ?? "")
                };
                sess.messages.push(toolMsg);
                sess.updatedAt = Date.now();
                saveSessions();

                if (sess.id === state.activeSessionId) {
                    renderMessageCard(toolMsg, sess.messages.length - 1);
                    scrollChatToBottom();
                    updateContextMeter();
                }
            }
        } else {
            finalReply = res.content || "";
            log.chat.warn(`Agent loop ended on turn ${turn + 1}/${maxTurns}: no tool calls`, { finishReason: res.finishReason, contentChars: finalReply.length });
            break;
        }
        if (turn === maxTurns - 1) {
            log.chat.warn(`Agent loop hit maxTurns (${maxTurns}) while still calling tools`);
            const notice = { text: `Stopped after ${maxTurns} turns (turn limit). Send a message to continue.`, isError: true };
            generationNotices.set(sess.id, notice);
            if (sess.id === state.activeSessionId) {
                appendSystemMessage(notice.text, notice.isError);
            }
        }
    }
    renderExplorerTree();
    return finalReply;
}

async function processUserMessage(text) {
    if (state.activeController) return;
    state.stageUpdatedInTurn = false;
    const sess = getActiveSession();
    const controller = new AbortController();
    state.activeController = controller;
    state.generationSessionId = sess.id;
    generationNotices.delete(sess.id);
    setBusyState();
    renderActiveSessionChat();
    renderExplorerTree();

    try {
        await runAgentLoop(sess, text, {
            depth: 0,
            maxTurns: getSettings().maxTurns,
            signal: controller.signal
        });
    } catch (err) {
        let notice;
        if (err?.name === "AbortError") {
            notice = { text: "Generation aborted." };
        } else {
            const msg = err?.message || String(err);
            log.api.error("Request failed:", err);
            const isCtxOrParse = /500|parse|context|token|quote|json/i.test(msg);
            notice = { text: `Request failed: ${msg}`, isError: true, showRecovery: isCtxOrParse };
        }
        if (state.sessions.includes(sess)) {
            generationNotices.set(sess.id, notice);
            if (sess.id === state.activeSessionId) {
                appendSystemMessage(notice.text, notice.isError, notice.showRecovery);
            }
        }
    } finally {
        state.activeController = null;
        state.generationSessionId = null;
        setBusyState();
        renderExplorerTree();
        if (!state.stageUpdatedInTurn) userInput.focus();
    }
}

// =========================================================================
// 8. SETTINGS MODAL & FILE UPLOAD HANDLING
// =========================================================================
function renderSettingsModalFiles() {
    modalFileList.innerHTML = "";
    if (state.middlemanOffline) {
        modalFileList.innerHTML = `<div class="offline-banner">Middleman offline at <code>${getApiBase()}</code></div>`;
        return;
    }
    if (!state.cachedFiles.length) {
        modalFileList.innerHTML = `<div style="color:var(--muted);font-size:12px;">No files in workspace.</div>`;
        return;
    }
    for (const f of state.cachedFiles) {
        const row = document.createElement("div");
        row.className = "modal-file-row";
        const info = document.createElement("span");
        info.textContent = `${f.name} (${formatBytes(f.size)})`;
        const acts = document.createElement("div");
        acts.style.cssText = "display:flex;gap:5px;";

        if (isHtmlFileName(f.name)) {
            const bRun = document.createElement("button");
            bRun.className = "tiny primary";
            bRun.textContent = "▶ Run";
            bRun.onclick = async () => {
                settingsModal.classList.add("hidden");
                try { await stageTools.renderStage({ file: f.name, title: f.name }); }
                catch (err) { appendSystemMessage(err.message, true); }
            };
            acts.appendChild(bRun);
        }

        const bPeek = document.createElement("button");
        bPeek.className = "tiny";
        bPeek.textContent = "Peek";
        bPeek.onclick = () => { settingsModal.classList.add("hidden"); openFilePeek(f.name); };

        const bDl = document.createElement("button");
        bDl.className = "tiny";
        bDl.textContent = "Download";
        bDl.onclick = () => {
            const a = document.createElement("a");
            a.href = apiUrl(`/api/files/raw?name=${encodeURIComponent(f.name)}&download=1`);
            a.download = f.name.split("/").pop();
            a.click();
        };

        const bDel = document.createElement("button");
        bDel.className = "tiny danger";
        bDel.textContent = "Delete";
        bDel.onclick = async () => {
            try {
                await deleteFileFromDB(f.name);
                await syncAllFileViews();
            } catch (err) {
                appendSystemMessage(`Delete failed: ${err.message}`, true);
            }
        };

        acts.append(bPeek, bDl, bDel);
        row.append(info, acts);
        modalFileList.appendChild(row);
    }
}

async function openSettingsModal() {
    const cfg = getSettings();
    cfgEndpoint.value = cfg.endpoint;
    cfgModel.value = cfg.model;
    cfgCtx.value = String(cfg.ctxLimit);
    cfgMaxTurns.value = String(cfg.maxTurns);
    settingsMsg.textContent = "";
    memoryEditor.value = JSON.stringify(getLlmMemory(), null, 2);
    memoryMsg.textContent = "";
    settingsModal.classList.remove("hidden");
    await syncAllFileViews();
    renderSettingsModalFiles();
    renderExplorerTree();
}

function saveSettingsFromModal() {
    const maxTurns = Number(cfgMaxTurns.value);
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) {
        settingsMsg.textContent = "Main chat loop limit must be a positive whole number.";
        settingsMsg.style.color = "var(--red)";
        return;
    }
    saveSettings({
        endpoint: cfgEndpoint.value.trim() || defaultEndpoint(),
        model: cfgModel.value.trim() || "local-rado",
        ctxLimit: Math.max(1024, Number(cfgCtx.value) || 32768),
        maxTurns
    });
    updateContextMeter();
    settingsMsg.style.color = "var(--green)";
    settingsMsg.textContent = "Saved.";
}

async function handleFileUploads(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    for (const f of files) {
        try {
            const rec = await saveFileToDB(f);
            appendSystemMessage(`Uploaded "${rec.name}" (${formatBytes(rec.size)}) to workspace.`);
        } catch (err) {
            appendSystemMessage(`Upload failed for "${f.name}": ${err.message}`, true);
        }
    }
    await syncAllFileViews();
}

// =========================================================================
// 9. EVENT BINDINGS & INIT
// =========================================================================
function bindEvents() {
    btnSend.addEventListener("click", () => {
        const text = userInput.value.trim();
        if (!text) return;
        userInput.value = "";
        userInput.style.height = "auto";
        processUserMessage(text);
    });

    btnStop.addEventListener("click", () => {
        if (state.activeController && state.generationSessionId === state.activeSessionId) state.activeController.abort();
    });

    userInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            btnSend.click();
        }
    });

    userInput.addEventListener("input", () => {
        userInput.style.height = "auto";
        userInput.style.height = `${Math.min(180, userInput.scrollHeight)}px`;
    });

    document.getElementById("btn-new-chat").addEventListener("click", createNewSession);
    document.getElementById("btn-upload").addEventListener("click", () => fileInput.click());
    document.getElementById("btn-modal-upload").addEventListener("click", () => fileInput.click());
    document.getElementById("btn-modal-new-file").addEventListener("click", () => {
        settingsModal.classList.add("hidden");
        startNewEmptyFileFlow();
    });
    document.getElementById("btn-compact").addEventListener("click", compactActiveSession);
    ctxMeter.addEventListener("click", compactActiveSession);

    chatFilter.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-kind]");
        if (btn) toggleKindHidden(btn.dataset.kind);
    });
    syncChatFilterButtons();

    document.getElementById("btn-clear-chat").addEventListener("click", () => {
        const sess = getActiveSession();
        if (runningSessions.has(sess.id) && sess.id !== state.generationSessionId) {
            appendSystemMessage("Cannot clear a delegated chat while it is running.", true);
            return;
        }
        if (state.activeController && state.generationSessionId === sess.id) state.activeController.abort();
        generationNotices.delete(sess.id);
        sess.messages = [];
        sess.updatedAt = Date.now();
        state.lastExactTokens = null;
        saveSessions();
        renderExplorerTree();
        renderActiveSessionChat();
        updateContextMeter();
    });

    document.getElementById("btn-stage").addEventListener("click", () => {
        if (stageWindow.classList.contains("hidden")) stageTools.showStageWindow();
        else stageTools.closeStage();
    });

    document.getElementById("btn-stage-log").addEventListener("click", async () => {
        await stageTools.flushStageLog();
        openFilePeek(stageTools.STAGE_LOG_FILE);
    });

    document.getElementById("btn-stage-restart").addEventListener("click", async () => {
        const last = stageTools.getLastStageConfig();
        if (!last) return;
        try { await stageTools.renderStage(last); }
        catch (err) { appendSystemMessage(`Stage restart failed: ${err.message}`, true); }
    });

    document.getElementById("btn-stage-close").addEventListener("click", stageTools.closeStage);

    initFilePeek({
        onChange: renderExplorerTree,
        onFilesChanged: syncAllFileViews,
        onError: (msg) => appendSystemMessage(msg, true),
        onRun: (file) => stageTools.renderStage({ file, title: file })
    });

    document.getElementById("btn-settings").addEventListener("click", openSettingsModal);
    document.getElementById("btn-close-settings").addEventListener("click", () => {
        settingsModal.classList.add("hidden");
        renderExplorerTree();
    });
    settingsModal.addEventListener("click", (e) => {
        if (e.target === settingsModal) {
            settingsModal.classList.add("hidden");
            renderExplorerTree();
        }
    });

    document.getElementById("btn-save-settings").addEventListener("click", saveSettingsFromModal);

    document.getElementById("btn-save-memory").addEventListener("click", () => {
        try {
            const parsed = JSON.parse(memoryEditor.value || "{}");
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("Memory must be a JSON object.");
            }
            saveLlmMemory(parsed);
            memoryMsg.textContent = "Memory JSON saved.";
            memoryMsg.style.color = "var(--green)";
        } catch (err) {
            memoryMsg.textContent = `Invalid JSON: ${err.message}`;
            memoryMsg.style.color = "var(--red)";
        }
    });

    document.getElementById("btn-clear-memory").addEventListener("click", () => {
        saveLlmMemory({});
        memoryEditor.value = "{}";
        memoryMsg.textContent = "Memory cleared.";
        memoryMsg.style.color = "var(--amber)";
    });

    fileInput.addEventListener("change", (e) => {
        handleFileUploads(e.target.files);
        e.target.value = "";
    });

    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            dragDepth += 1;
            dropOverlay.classList.remove("hidden");
        }
    });
    window.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    });
    window.addEventListener("dragleave", () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) dropOverlay.classList.add("hidden");
    });
    window.addEventListener("drop", (e) => {
        e.preventDefault();
        dragDepth = 0;
        dropOverlay.classList.add("hidden");
        if (e.dataTransfer?.files?.length) handleFileUploads(e.dataTransfer.files);
    });

    makeWindowDraggable(stageWindow, stageHeader);

    // Ctrl/Cmd-A inside a floating window selects only that window's body, not the whole page.
    const floatingBodies = [
        { winEl: stageWindow, bodyEl: stageBody },
        getPeekElements()
    ];
    let pointerWindow = null;
    for (const entry of floatingBodies) {
        entry.winEl.addEventListener("pointerdown", () => { pointerWindow = entry; });
    }
    document.addEventListener("pointerdown", (e) => {
        if (!e.target.closest?.(".floating-window")) pointerWindow = null;
    });
    document.addEventListener("keydown", (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "a") return;
        if (!pointerWindow || pointerWindow.winEl.classList.contains("hidden")) return;
        if (e.target.closest?.("input, textarea, [contenteditable]")) return;
        e.preventDefault();
        const range = document.createRange();
        range.selectNodeContents(pointerWindow.bodyEl);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    });

    if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(() => stageTools.updateStageDimsDisplay()).observe(stageBody);
    }
}

async function init() {
    await loadServerFeatures();
    initTasksUI();
    stageTools.initStageUI({
        stageWindow,
        stageHeader,
        stageTitle,
        stageBody,
        stageStatus,
        stageDims,
        onStateChange: renderExplorerTree,
        onLogFlush: (lines) => showLiveText(stageTools.STAGE_LOG_FILE, lines.join("\n"))
    });

    initExplorer({
        chats: {
            create: createNewSession,
            switchTo: switchToSession,
            duplicate: duplicateSession,
            exportJson: exportSessionJson,
            rename: renameSession,
            remove: deleteSession
        },
        onError: (msg) => appendSystemMessage(msg, true),
        onUploadRequest: () => fileInput.click(),
        insertIntoPrompt,
        openSettings: openSettingsModal,
        isSettingsOpen: () => !settingsModal.classList.contains("hidden"),
        onFilesSynced: () => { if (!settingsModal.classList.contains("hidden")) renderSettingsModalFiles(); }
    });
    bindEvents();
    renderActiveSessionChat();
    updateContextMeter();
    renderExplorerTree();
    syncAllFileViews();
    watchWorkspaceFiles(() => syncAllFileViews());
    log.system.info(`RADo Modular Frontend ready (${getTools().length} tools loaded). Type dbg.help() for logger commands.`);
}

init();
