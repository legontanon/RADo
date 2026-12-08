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
    isImageFile,
    isTextFile,
    getApiBase,
    apiJson,
    apiUrl,
    defaultEndpoint,
    getSettings,
    saveSettings,
    getLlmMemory,
    saveLlmMemory,
    getAllFiles,
    watchWorkspaceFiles,
    getFileByName,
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
import { renderMarkdown, isMarkdownFileName } from "./markdown.js";
import { initTasksUI } from "./tasks_ui.js";
import { createThinkParser } from "./think_stream.js";

import * as memoryTools from "./tools/memory.js";
import * as fileTools from "./tools/files.js";
import * as webTools from "./tools/web.js";
import * as sysjournalTools from "./tools/sysjournal.js";
import * as sandboxTools from "./tools/sandbox.js";
import * as pythonTaskTools from "./tools/tasks.js";
import * as stageTools from "./tools/window.js";
import * as chatTools from "./tools/chat.js";

// =========================================================================
// 1. AUTONOMOUS TOOL REGISTRY & SYSTEM PROMPT
// =========================================================================
const TOOL_COLLECTIONS = [
    sandboxTools,
    memoryTools,
    fileTools,
    webTools,
    sysjournalTools,
    pythonTaskTools,
    stageTools,
    chatTools
];

const TASKS_PROMPT_LINE = "- `run_python_task`: Runs a Python 3 script in the server-side sandbox and returns stdout/stderr/exit code. Use it to test Python code or inspect data in the workspace.";

let TOOLS = [];
let TOOL_HANDLERS = {};
let SYSTEM_PROMPT = "";

// Exposes only the tool modules whose server feature is enabled (a module without `feature` is always exposed).
function applyServerFeatures(features) {
    const enabled = TOOL_COLLECTIONS.filter((mod) => !mod.feature || features[mod.feature]);
    TOOLS = enabled.flatMap((mod) => mod.schemas || []);
    TOOL_HANDLERS = Object.assign({}, ...enabled.map((mod) => mod.handlers || {}));
    SYSTEM_PROMPT = buildSystemPrompt(!!features.tasks);
}

async function loadServerFeatures() {
    try {
        const info = await apiJson("/api/info");
        applyServerFeatures(info.features || {});
    } catch (err) {
        log.api.warn("Could not read /api/info; optional tools disabled.", err);
        applyServerFeatures({});
    }
}

function buildSystemPrompt(tasksEnabled) {
    return [
    "You are a capable local AI assistant running on llama.cpp with a browser frontend and Python middleman.",
    "",
    "CAPABILITIES & TOOLS:",
    "- `execute_js`: Run JavaScript in a network-isolated browser sandbox with an async `fs` workspace bridge (`await fs.list()`, `await fs.read(name)`, `await fs.readBytes(name)`, `await fs.write(name, content)`, `await fs.writeBytes(name, uint8Array)`, `await fs.append(name, content)`, `await fs.patch(name, find, replace)`, `await fs.transform(name, fn, outName?)`, `await fs.rename(old, new)`, `await fs.delete(name)`, `await fs.backup(name, label)`, `await fs.exists(name)`).",
    "- `get_memory` / `save_memory` / `delete_memory`: Persistent JSON key-value memory in localStorage. Check `get_memory` when recalling facts instead of assuming.",
    "- `list_user_files` / `read_user_file` / `write_user_file` / `patch_user_file` / `append_user_file` / `rename_user_file` / `delete_user_file` / `backup_user_file`: Persistent files on disk inside the jailed workspace directory. `read_user_file` supports exact 1-indexed `start_line`/`end_line` pagination as well as `offset`/`max_chars`.",
    "- `web_search` / `web_fetch`: Search the web and fetch readable text/links from public HTTP/HTTPS URLs via the Python middleman.",
    "- `show_in_window` / `stage_eval` / `read_stage_log`: Interactive HTML/Canvas/SVG/Three.js Stage window with live DOM/state evaluation (`stage_eval`) and automatic logging to `stage.log`.",
    "- `run_python_task`: Runs a Python 3 script in the server-side sandbox and returns stdout/stderr/exit code. Use it to test Python code or inspect data in the workspace.",
    "- `create_chat` / `send_to_chat` / `list_chats` / `read_chat`: Spawn and converse with separate worker chat sessions to delegate subtasks in isolated context windows.",
    ...(tasksEnabled ? [TASKS_PROMPT_LINE] : []),
    "",
    "WORKFLOW & BEST PRACTICES:",
    "1. Keep large data OUT of chat context: use `execute_js` with `fs.read()` / `fs.transform()` / `fs.write()` to split, refactor, or analyze large files without piping them through tool-call JSON.",
    "2. For targeted edits to existing files, prefer `patch_user_file` or `append_user_file` over rewriting huge files in a single `write_user_file` call.",
    "3. BACKUP POLICY: Always save working code and Stage scenes to workspace files, call `backup_user_file` with a descriptive milestone label before major refactors or risky overwrites, and note milestone filenames in memory.",
    "4. STAGE RULE: Always save interactive visuals/games to a workspace `.html` file first and launch `show_in_window({ file: \"...\" })`. Reserve inline `html` strictly for quick throwaway tests. Note that `width` and `height` specify the INNER iframe viewport size (window chrome is excluded). Inside Stage, `window.dbg` / `window.stageLog` automatically logs to `stage.log`, and `stage_eval` lets you inspect live DOM/game state.",
    "",
    "FORMATTING: Write every reply in Markdown. Use headings, bullet or numbered lists, **bold** for key terms, tables for tabular data, and fenced code blocks with a language tag for code. Do not use raw HTML."
  ].join("\n");
}

async function executeToolCall(toolCall, ctx = {}) {
    const name = toolCall?.function?.name || "";
    const handler = TOOL_HANDLERS[name];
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
// 2. SSE STREAMING CLIENT
// =========================================================================
async function callLlmStream(messages, { signal, onDelta }) {
    const cfg = getSettings();
    const body = {
        model: cfg.model,
        messages,
        tools: TOOLS,
        tool_choice: "auto",
        stream: true,
        stream_options: { include_usage: true }
    };

    log.api.debug("POST", cfg.endpoint, { messages: messages.length });
    const res = await fetch(cfg.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`HTTP ${res.status} ${res.statusText}: ${errText}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    let fullContent = "";
    let fullReasoning = "";
    let finishReason = null;
    let usage = null;
    const toolCallMap = new Map();

    // onDelta receives only the new text: { content?: string, reasoning?: string }.
    const addContent = (txt) => { fullContent += txt; onDelta?.({ content: txt }); };
    const addReasoning = (txt) => { fullReasoning += txt; onDelta?.({ reasoning: txt }); };
    const thinkParser = createThinkParser({ onContent: addContent, onReasoning: addReasoning });

    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith(":") || !trimmed.startsWith("data:")) continue;
            const payloadStr = trimmed.slice(5).trim();
            if (payloadStr === "[DONE]") continue;

            let chunk;
            try { chunk = JSON.parse(payloadStr); } catch { continue; }

            if (chunk.usage && typeof chunk.usage.total_tokens === "number") {
                usage = chunk.usage;
            } else if (chunk.timings && typeof chunk.timings.prompt_n === "number") {
                usage = {
                    prompt_tokens: chunk.timings.prompt_n,
                    completion_tokens: chunk.timings.predicted_n || 0,
                    total_tokens: (chunk.timings.prompt_n || 0) + (chunk.timings.predicted_n || 0)
                };
            }

            const choice = chunk.choices?.[0];
            if (!choice) continue;
            if (choice.finish_reason) finishReason = choice.finish_reason;

            const delta = choice.delta || {};
            if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
                addReasoning(delta.reasoning_content);
            }
            if (typeof delta.content === "string" && delta.content) {
                thinkParser.push(delta.content);
            }
            if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                    const idx = tc.index ?? 0;
                    let entry = toolCallMap.get(idx);
                    if (!entry) {
                        entry = { id: tc.id || generateId("call"), type: "function", function: { name: "", arguments: "" } };
                        toolCallMap.set(idx, entry);
                    }
                    if (tc.id) entry.id = tc.id;
                    if (tc.function?.name) entry.function.name += tc.function.name;
                    if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
                }
            }
        }
    }

    thinkParser.flush();

    const toolCalls = Array.from(toolCallMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v);

    return { content: fullContent, reasoning: fullReasoning, toolCalls, finishReason, usage };
}

// =========================================================================
// 3. DOM REFERENCES & SESSION ACTIONS
// =========================================================================
const chatArea = document.getElementById("chat-area");
const userInput = document.getElementById("user-input");
const btnSend = document.getElementById("btn-send");
const btnStop = document.getElementById("btn-stop");
const ctxMeter = document.getElementById("ctx-meter");
const fileInput = document.getElementById("file-input");
const explorerSidebar = document.getElementById("explorer-sidebar");
const explorerBody = document.getElementById("explorer-body");
const btnExplorer = document.getElementById("btn-explorer");
const chatFilter = document.getElementById("chat-filter");

// Card kinds hidden for every session. Per-message hiding lives on msg._hidden.
const hiddenKinds = new Set(readJsonStorage(KEYS.hiddenKinds, []));

const stageWindow = document.getElementById("stage-window");
const stageHeader = document.getElementById("stage-header");
const stageTitle = document.getElementById("stage-title");
const stageBody = document.getElementById("stage-body");
const stageStatus = document.getElementById("stage-status");
const stageDims = document.getElementById("stage-dims");

const peekWindow = document.getElementById("peek-window");
const peekHeader = document.getElementById("peek-header");
const peekTitle = document.getElementById("peek-title");
const peekBody = document.getElementById("peek-body");
const peekPre = document.getElementById("peek-content-pre");
const peekEditor = document.getElementById("peek-editor");
const peekImage = document.getElementById("peek-image");
const peekMeta = document.getElementById("peek-meta");
const peekStatus = document.getElementById("peek-status");
const btnPeekRun = document.getElementById("btn-peek-run");
const btnPeekEdit = document.getElementById("btn-peek-edit");
const btnPeekSave = document.getElementById("btn-peek-save");
const btnPeekMd = document.getElementById("btn-peek-md");
const peekMarkdown = document.getElementById("peek-markdown");

const settingsModal = document.getElementById("settings-modal");
const cfgEndpoint = document.getElementById("cfg-endpoint");
const cfgModel = document.getElementById("cfg-model");
const cfgCtx = document.getElementById("cfg-ctx");
const settingsMsg = document.getElementById("settings-msg");
const modalFileList = document.getElementById("modal-file-list");
const memoryEditor = document.getElementById("memory-editor");
const memoryMsg = document.getElementById("memory-msg");
const dropOverlay = document.getElementById("drop-overlay");

function setBusyState(busy) {
    btnSend.classList.toggle("hidden", busy);
    btnStop.classList.toggle("hidden", !busy);
    userInput.disabled = busy;
}

function createNewSession() {
    if (state.activeController) state.activeController.abort();
    const s = createEmptySessionObject("New Chat");
    state.sessions.unshift(s);
    state.activeSessionId = s.id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    userInput.focus();
}

function switchToSession(id) {
    if (id === state.activeSessionId) return;
    if (state.activeController) state.activeController.abort();
    if (!state.sessions.some((s) => s.id === id)) return;
    state.activeSessionId = id;
    state.lastExactTokens = null;
    saveSessions();
    renderExplorerTree();
    renderActiveSessionChat();
    updateContextMeter();
    userInput.focus();
}

function duplicateSession(sess) {
    if (state.activeController) state.activeController.abort();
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
}

function deleteSession(id) {
    if (state.activeController && id === state.activeSessionId) state.activeController.abort();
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
    let chars = SYSTEM_PROMPT.length + (sess.systemPrompt?.length || 0) + 1200;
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
    chatArea.innerHTML = "";
    if (!sess.messages.length) {
        renderEmptyState();
        return;
    }
    sess.messages.forEach((m, i) => renderMessageCard(m, i));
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
        ? `${SYSTEM_PROMPT}\n\nDELEGATED WORKER INSTRUCTIONS:\n${sess.systemPrompt}`
        : SYSTEM_PROMPT;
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

async function runAgentLoop(sess, userText, { depth = 0, maxTurns = 10, signal, renderToMainUI = true } = {}) {
    const userMsg = { role: "user", content: userText };
    sess.messages.push(userMsg);
    if (!sess.customTitle && sess.messages.length === 1) {
        sess.title = deriveSessionTitle(userText);
    }
    sess.updatedAt = Date.now();
    saveSessions();
    renderExplorerTree();

    if (renderToMainUI && sess.id === state.activeSessionId) {
        renderMessageCard(userMsg, sess.messages.length - 1);
        scrollChatToBottom();
        updateContextMeter();
    }

    let finalReply = "";
    for (let turn = 0; turn < maxTurns; turn++) {
        const apiMessages = buildApiMessages(sess);
        const streamUI = (renderToMainUI && sess.id === state.activeSessionId) ? createStreamingCard() : null;

        let res;
        try {
            res = await callLlmStream(apiMessages, {
                signal,
                onDelta: (d) => streamUI?.update(d)
            });
        } finally {
            streamUI?.remove();
        }

        if (res.usage?.total_tokens && renderToMainUI && sess.id === state.activeSessionId) {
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

        if (renderToMainUI && sess.id === state.activeSessionId) {
            renderMessageCard(assistantMsg, sess.messages.length - 1);
            scrollChatToBottom();
            updateContextMeter();
        }

        if (res.toolCalls.length > 0) {
            for (const tc of res.toolCalls) {
                if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
                const resultText = await executeToolCall(tc, { depth, sessionId: sess.id, signal });
                const toolMsg = {
                    role: "tool",
                    tool_call_id: tc.id,
                    _toolName: tc.function?.name || "tool",
                    content: String(resultText ?? "")
                };
                sess.messages.push(toolMsg);
                sess.updatedAt = Date.now();
                saveSessions();

                if (renderToMainUI && sess.id === state.activeSessionId) {
                    renderMessageCard(toolMsg, sess.messages.length - 1);
                    scrollChatToBottom();
                    updateContextMeter();
                }
            }
        } else {
            finalReply = res.content || "";
            break;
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
    setBusyState(true);

    try {
        await runAgentLoop(sess, text, {
            depth: 0,
            maxTurns: 12,
            signal: controller.signal,
            renderToMainUI: true
        });
    } catch (err) {
        if (err?.name === "AbortError") {
            appendSystemMessage("Generation aborted.");
        } else {
            const msg = err?.message || String(err);
            log.api.error("Request failed:", err);
            const isCtxOrParse = /500|parse|context|token|quote|json/i.test(msg);
            appendSystemMessage(`Request failed: ${msg}`, true, isCtxOrParse);
        }
    } finally {
        state.activeController = null;
        setBusyState(false);
        if (!state.stageUpdatedInTurn) userInput.focus();
    }
}

// =========================================================================
// 6. FILE PEEK WINDOW
// =========================================================================
const peekState = {
    fileName: null,
    editing: false,
    isText: false,
    isMarkdown: false,
    showSource: false,
    objectUrl: null
};

function clearPeekObjectUrl() {
    if (peekState.objectUrl) {
        URL.revokeObjectURL(peekState.objectUrl);
        peekState.objectUrl = null;
    }
}

async function openFilePeek(name, { edit = false } = {}) {
    try {
        const rec = await getFileByName(name);
        if (!rec) {
            appendSystemMessage(`File "${name}" not found.`, true);
            return;
        }
        clearPeekObjectUrl();
        peekState.fileName = rec.name;
        peekState.editing = false;
        peekState.isText = isTextFile(rec) || rec.size === 0 || edit;

        peekTitle.textContent = rec.name;
        peekMeta.textContent = `${formatBytes(rec.size)} · ${rec.type}`;
        peekStatus.textContent = "";

        peekPre.classList.add("hidden");
        peekMarkdown.classList.add("hidden");
        peekEditor.classList.add("hidden");
        peekImage.classList.add("hidden");
        btnPeekEdit.classList.add("hidden");
        btnPeekSave.classList.add("hidden");
        btnPeekMd.classList.add("hidden");
        btnPeekRun.classList.toggle("hidden", !isHtmlFileName(rec.name));

        if (isImageFile(rec) && !edit) {
            peekState.objectUrl = URL.createObjectURL(rec.blob);
            peekImage.src = peekState.objectUrl;
            peekImage.classList.remove("hidden");
        } else if (peekState.isText) {
            const txt = await rec.blob.text();
            peekPre.textContent = txt;
            peekEditor.value = txt;
            peekState.isMarkdown = isMarkdownFileName(rec.name);
            peekState.showSource = false;
            if (edit) {
                peekState.editing = true;
                peekEditor.classList.remove("hidden");
                btnPeekSave.classList.remove("hidden");
                btnPeekEdit.textContent = "View";
                btnPeekEdit.classList.remove("hidden");
                peekStatus.textContent = "Paste text and Save (Ctrl+S)";
            } else {
                showPeekTextView();
                btnPeekEdit.textContent = "Edit";
                btnPeekEdit.classList.remove("hidden");
            }
            btnPeekMd.classList.toggle("hidden", !peekState.isMarkdown);
            btnPeekMd.textContent = "Source";
        } else {
            peekPre.textContent = `[Binary file: ${rec.name}, ${formatBytes(rec.size)}, ${rec.type}]`;
            peekPre.classList.remove("hidden");
        }

        peekWindow.classList.remove("hidden");
        bringToFront(peekWindow);
        if (peekState.editing) setTimeout(() => peekEditor.focus(), 20);
        renderExplorerTree();
    } catch (err) {
        appendSystemMessage(`Failed to open "${name}": ${err.message}`, true);
    }
}

// Shows the read-only text view: rendered Markdown for .md files unless Source is toggled on.
function showPeekTextView() {
    const rendered = peekState.isMarkdown && !peekState.showSource;
    if (rendered) peekMarkdown.innerHTML = renderMarkdown(peekEditor.value);
    peekMarkdown.classList.toggle("hidden", !rendered);
    peekPre.classList.toggle("hidden", rendered);
    peekPre.textContent = peekEditor.value;
}

function closeFilePeek() {
    clearPeekObjectUrl();
    peekState.fileName = null;
    peekState.editing = false;
    peekState.isMarkdown = false;
    peekState.showSource = false;
    peekMarkdown.innerHTML = "";
    peekPre.textContent = "";
    peekEditor.value = "";
    peekWindow.classList.add("hidden");
    renderExplorerTree();
}

// =========================================================================
// 7. RIGHT-HAND WORKSPACE EXPLORER TREE
// =========================================================================
let treeCollapse = readJsonStorage(KEYS.treeCollapse, {});
if (!treeCollapse || typeof treeCollapse !== "object") treeCollapse = {};
let creatingNewFile = false;

function startNewEmptyFileFlow() {
    setExplorerOpen(true);
    treeCollapse["root:files"] = false;
    writeJsonStorage(KEYS.treeCollapse, treeCollapse);
    creatingNewFile = true;
    renderExplorerTree();
}

function isCollapsed(key) {
    return Boolean(treeCollapse[key]);
}

function toggleCollapse(key) {
    treeCollapse[key] = !treeCollapse[key];
    writeJsonStorage(KEYS.treeCollapse, treeCollapse);
    renderExplorerTree();
}

function setExplorerOpen(open) {
    explorerSidebar.classList.toggle("hidden", !open);
    btnExplorer.classList.toggle("active-toggle", open);
    localStorage.setItem(KEYS.explorerOpen, open ? "1" : "0");
}

function promptInlineRename(rowEl, currentVal, onCommit) {
    const input = document.createElement("input");
    input.type = "text";
    input.value = currentVal;
    input.style.cssText = "width:100%;font-size:12px;padding:2px 5px;";
    rowEl.innerHTML = "";
    rowEl.appendChild(input);
    input.focus();
    input.select();

    let done = false;
    const finish = async (save) => {
        if (done) return;
        done = true;
        const next = input.value.trim();
        if (save && next && next !== currentVal) await onCommit(next);
        else renderExplorerTree();
    };
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
}

function buildFileHierarchy(files) {
    const root = { folders: new Map(), files: [] };
    for (const f of files) {
        const parts = f.name.split("/");
        let node = root;
        for (let i = 0; i < parts.length - 1; i++) {
            const seg = parts[i];
            if (!node.folders.has(seg)) node.folders.set(seg, { folders: new Map(), files: [] });
            node = node.folders.get(seg);
        }
        node.files.push({ ...f, leaf: parts[parts.length - 1] });
    }
    return root;
}

function renderExplorerTree() {
    explorerBody.innerHTML = "";

    // --- CHATS BRANCH ---
    const chatsSec = document.createElement("div");
    chatsSec.className = "tree-section";
    const chatsHead = document.createElement("div");
    chatsHead.className = "tree-section-head";
    chatsHead.innerHTML = `<span class="left"><span>${isCollapsed("root:chats") ? "▸" : "▾"}</span><span>Chats (${state.sessions.length})</span></span>`;
    const btnAddChat = document.createElement("button");
    btnAddChat.className = "tiny";
    btnAddChat.textContent = "+";
    btnAddChat.title = "New Chat";
    btnAddChat.onclick = (e) => { e.stopPropagation(); createNewSession(); };
    chatsHead.appendChild(btnAddChat);
    chatsHead.onclick = () => toggleCollapse("root:chats");
    chatsSec.appendChild(chatsHead);

    if (!isCollapsed("root:chats")) {
        const body = document.createElement("div");
        body.className = "tree-section-body";

        const byId = new Map(state.sessions.map((s) => [s.id, s]));
        const childrenMap = new Map();
        const roots = [];
        for (const s of state.sessions) {
            if (s.parentId && byId.has(s.parentId) && s.parentId !== s.id) {
                if (!childrenMap.has(s.parentId)) childrenMap.set(s.parentId, []);
                childrenMap.get(s.parentId).push(s);
            } else {
                roots.push(s);
            }
        }

        const renderChatNode = (s, depth) => {
            const kids = childrenMap.get(s.id) || [];
            const cKey = `chat:${s.id}`;
            const row = document.createElement("div");
            row.className = `tree-row${s.id === state.activeSessionId ? " active" : ""}`;
            row.style.paddingLeft = `${6 + depth * 12}px`;

            const lbl = document.createElement("div");
            lbl.className = "tree-label";
            if (kids.length) {
                const twist = document.createElement("span");
                twist.textContent = isCollapsed(cKey) ? "▸" : "▾";
                twist.onclick = (e) => { e.stopPropagation(); toggleCollapse(cKey); };
                lbl.appendChild(twist);
            }
            if (s.parentId) {
                const b = document.createElement("span");
                b.className = "badge";
                b.textContent = "sub";
                lbl.appendChild(b);
            }
            const titleSpan = document.createElement("span");
            titleSpan.textContent = s.title || "Untitled";
            titleSpan.title = `${s.title} (${s.messages.length} msgs, ${formatShortTime(s.updatedAt)})`;
            lbl.appendChild(titleSpan);

            const acts = document.createElement("div");
            acts.className = "tree-actions";

            const bRen = document.createElement("button");
            bRen.className = "tiny";
            bRen.textContent = "Ren";
            bRen.onclick = (e) => {
                e.stopPropagation();
                promptInlineRename(row, s.title || "", (next) => {
                    s.title = next;
                    s.customTitle = true;
                    saveSessions();
                    renderExplorerTree();
                });
            };

            const bDup = document.createElement("button");
            bDup.className = "tiny";
            bDup.textContent = "Dup";
            bDup.onclick = (e) => { e.stopPropagation(); duplicateSession(s); };

            const bExp = document.createElement("button");
            bExp.className = "tiny";
            bExp.textContent = "↓";
            bExp.title = "Export JSON";
            bExp.onclick = (e) => { e.stopPropagation(); exportSessionJson(s); };

            const bDel = document.createElement("button");
            bDel.className = "tiny danger";
            bDel.textContent = "×";
            bDel.onclick = (e) => { e.stopPropagation(); deleteSession(s.id); };

            acts.append(bRen, bDup, bExp, bDel);
            row.append(lbl, acts);
            row.onclick = () => switchToSession(s.id);
            body.appendChild(row);

            if (kids.length && !isCollapsed(cKey)) {
                kids.forEach((k) => renderChatNode(k, depth + 1));
            }
        };

        roots.forEach((r) => renderChatNode(r, 0));
        chatsSec.appendChild(body);
    }
    explorerBody.appendChild(chatsSec);

    // --- FILES BRANCH ---
    const filesSec = document.createElement("div");
    filesSec.className = "tree-section";
    const filesHead = document.createElement("div");
    filesHead.className = "tree-section-head";
    filesHead.innerHTML = `<span class="left"><span>${isCollapsed("root:files") ? "▸" : "▾"}</span><span>Files (${state.cachedFiles.length})</span></span>`;
    const filesHeadActs = document.createElement("div");
    filesHeadActs.style.cssText = "display:flex;gap:4px;";
    const btnNewFile = document.createElement("button");
    btnNewFile.className = "tiny primary";
    btnNewFile.textContent = "+ New";
    btnNewFile.title = "Create empty text file to paste into";
    btnNewFile.onclick = (e) => { e.stopPropagation(); startNewEmptyFileFlow(); };
    const btnUp = document.createElement("button");
    btnUp.className = "tiny";
    btnUp.textContent = "↑";
    btnUp.title = "Upload Files";
    btnUp.onclick = (e) => { e.stopPropagation(); fileInput.click(); };
    filesHeadActs.append(btnNewFile, btnUp);
    filesHead.appendChild(filesHeadActs);
    filesHead.onclick = () => toggleCollapse("root:files");
    filesSec.appendChild(filesHead);

    if (!isCollapsed("root:files")) {
        const body = document.createElement("div");
        body.className = "tree-section-body";

        if (creatingNewFile) {
            const newRow = document.createElement("div");
            newRow.className = "tree-row";
            newRow.style.cursor = "default";
            const nameInput = document.createElement("input");
            nameInput.type = "text";
            nameInput.placeholder = "filename.txt";
            nameInput.style.cssText = "flex:1;min-width:0;font-size:12px;padding:3px 6px;";

            const commitCreate = async () => {
                const fname = nameInput.value.trim();
                if (!fname) {
                    creatingNewFile = false;
                    renderExplorerTree();
                    return;
                }
                creatingNewFile = false;
                try {
                    const rec = await writeTextFileToDB(fname, "");
                    await syncAllFileViews();
                    await openFilePeek(rec.name, { edit: true });
                } catch (err) {
                    appendSystemMessage(`Create file failed: ${err.message}`, true);
                    renderExplorerTree();
                }
            };

            const btnOk = document.createElement("button");
            btnOk.className = "tiny primary";
            btnOk.textContent = "✓";
            btnOk.onclick = (e) => { e.stopPropagation(); commitCreate(); };

            const btnCancel = document.createElement("button");
            btnCancel.className = "tiny";
            btnCancel.textContent = "×";
            btnCancel.onclick = (e) => { e.stopPropagation(); creatingNewFile = false; renderExplorerTree(); };

            nameInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") { e.preventDefault(); commitCreate(); }
                else if (e.key === "Escape") { creatingNewFile = false; renderExplorerTree(); }
            });

            newRow.append(nameInput, btnOk, btnCancel);
            body.appendChild(newRow);
            setTimeout(() => nameInput.focus(), 10);
        }

        if (state.middlemanOffline) {
            const off = document.createElement("div");
            off.className = "offline-banner";
            off.innerHTML = `<span>Middleman offline at <code>${getApiBase()}</code></span>`;
            const btnRetry = document.createElement("button");
            btnRetry.className = "tiny";
            btnRetry.textContent = "Retry Connection";
            btnRetry.onclick = () => syncAllFileViews();
            off.appendChild(btnRetry);
            body.appendChild(off);
        } else if (!state.cachedFiles.length) {
            const empty = document.createElement("div");
            empty.style.cssText = "padding:6px;font-size:11.5px;color:var(--muted);";
            empty.textContent = "No files in workspace yet.";
            body.appendChild(empty);
        } else {
            const tree = buildFileHierarchy(state.cachedFiles);
            const renderDir = (node, prefix, depth) => {
                const folders = Array.from(node.folders.keys()).sort();
                for (const fname of folders) {
                    const fPath = prefix ? `${prefix}/${fname}` : fname;
                    const cKey = `dir:${fPath}`;
                    const row = document.createElement("div");
                    row.className = "tree-row";
                    row.style.paddingLeft = `${6 + depth * 12}px`;
                    row.innerHTML = `<div class="tree-label"><span>${isCollapsed(cKey) ? "▸" : "▾"}</span><span>📁 ${fname}</span></div>`;
                    row.onclick = () => toggleCollapse(cKey);
                    body.appendChild(row);
                    if (!isCollapsed(cKey)) renderDir(node.folders.get(fname), fPath, depth + 1);
                }

                const sortedFiles = [...node.files].sort((a, b) => a.leaf.localeCompare(b.leaf));
                for (const f of sortedFiles) {
                    const row = document.createElement("div");
                    row.className = `tree-row${peekState.fileName === f.name && !peekWindow.classList.contains("hidden") ? " active" : ""}`;
                    row.style.paddingLeft = `${6 + depth * 12}px`;

                    const lbl = document.createElement("div");
                    lbl.className = "tree-label";
                    lbl.title = `${f.name} (${formatBytes(f.size)})`;
                    lbl.textContent = f.leaf;

                    const acts = document.createElement("div");
                    acts.className = "tree-actions";

                    if (isHtmlFileName(f.name)) {
                        const bRun = document.createElement("button");
                        bRun.className = "tiny primary";
                        bRun.textContent = "▶";
                        bRun.title = "Run in Stage";
                        bRun.onclick = async (e) => {
                            e.stopPropagation();
                            try { await stageTools.renderStage({ file: f.name, title: f.name }); }
                            catch (err) { appendSystemMessage(err.message, true); }
                        };
                        acts.appendChild(bRun);
                    }

                    const bIns = document.createElement("button");
                    bIns.className = "tiny";
                    bIns.textContent = "Ins";
                    bIns.title = "Insert filename into prompt";
                    bIns.onclick = (e) => {
                        e.stopPropagation();
                        userInput.value += (userInput.value && !userInput.value.endsWith(" ") ? " " : "") + f.name + " ";
                        userInput.focus();
                    };

                    const bRen = document.createElement("button");
                    bRen.className = "tiny";
                    bRen.textContent = "Ren";
                    bRen.onclick = (e) => {
                        e.stopPropagation();
                        promptInlineRename(row, f.name, async (next) => {
                            try {
                                await renameFileInDB(f.name, next);
                                if (peekState.fileName === f.name) peekState.fileName = next;
                                await syncAllFileViews();
                            } catch (err) {
                                appendSystemMessage(`Rename failed: ${err.message}`, true);
                                renderExplorerTree();
                            }
                        });
                    };

                    const bDel = document.createElement("button");
                    bDel.className = "tiny danger";
                    bDel.textContent = "×";
                    bDel.onclick = async (e) => {
                        e.stopPropagation();
                        try {
                            await deleteFileFromDB(f.name);
                            if (peekState.fileName === f.name) closeFilePeek();
                            await syncAllFileViews();
                        } catch (err) {
                            appendSystemMessage(`Delete failed: ${err.message}`, true);
                        }
                    };

                    acts.append(bIns, bRen, bDel);
                    row.append(lbl, acts);
                    row.onclick = () => openFilePeek(f.name);
                    body.appendChild(row);
                }
            };
            renderDir(tree, "", 0);
        }
        filesSec.appendChild(body);
    }
    explorerBody.appendChild(filesSec);

    // --- WINDOWS BRANCH ---
    const winSec = document.createElement("div");
    winSec.className = "tree-section";
    const winHead = document.createElement("div");
    winHead.className = "tree-section-head";
    winHead.innerHTML = `<span class="left"><span>${isCollapsed("root:windows") ? "▸" : "▾"}</span><span>Windows</span></span>`;
    winHead.onclick = () => toggleCollapse("root:windows");
    winSec.appendChild(winHead);

    if (!isCollapsed("root:windows")) {
        const body = document.createElement("div");
        body.className = "tree-section-body";

        const stageOpen = !stageWindow.classList.contains("hidden");
        const sRow = document.createElement("div");
        sRow.className = "tree-row";
        sRow.innerHTML = `<div class="tree-label"><span class="dot${stageOpen ? " live" : ""}"></span><span>Stage${stageOpen ? `: ${stageTitle.textContent}` : ""}</span></div>`;
        const sActs = document.createElement("div");
        sActs.className = "tree-actions";
        const bLog = document.createElement("button");
        bLog.className = "tiny";
        bLog.textContent = "Log";
        bLog.onclick = async (e) => { e.stopPropagation(); await stageTools.flushStageLog(); openFilePeek(stageTools.STAGE_LOG_FILE); };
        sActs.appendChild(bLog);
        if (stageOpen) {
            const bClose = document.createElement("button");
            bClose.className = "tiny danger";
            bClose.textContent = "×";
            bClose.onclick = (e) => { e.stopPropagation(); stageTools.closeStage(); };
            sActs.appendChild(bClose);
        }
        sRow.appendChild(sActs);
        sRow.onclick = () => {
            if (stageOpen) bringToFront(stageWindow);
            else {
                stageWindow.classList.remove("hidden");
                bringToFront(stageWindow);
                stageTools.updateStageDimsDisplay();
                renderExplorerTree();
            }
        };
        body.appendChild(sRow);

        const peekOpen = !peekWindow.classList.contains("hidden");
        const pRow = document.createElement("div");
        pRow.className = "tree-row";
        pRow.innerHTML = `<div class="tree-label"><span class="dot${peekOpen ? " live" : ""}"></span><span>File Peek${peekOpen && peekState.fileName ? `: ${peekState.fileName}` : ""}</span></div>`;
        if (peekOpen) {
            const bClose = document.createElement("button");
            bClose.className = "tiny danger";
            bClose.textContent = "×";
            bClose.onclick = (e) => { e.stopPropagation(); closeFilePeek(); };
            pRow.appendChild(bClose);
        }
        pRow.onclick = () => { if (peekOpen) bringToFront(peekWindow); };
        body.appendChild(pRow);

        const cfgOpen = !settingsModal.classList.contains("hidden");
        const cRow = document.createElement("div");
        cRow.className = "tree-row";
        cRow.innerHTML = `<div class="tree-label"><span class="dot${cfgOpen ? " live" : ""}"></span><span>Storage &amp; Settings</span></div>`;
        cRow.onclick = () => openSettingsModal();
        body.appendChild(cRow);

        winSec.appendChild(body);
    }
    explorerBody.appendChild(winSec);
}

async function syncAllFileViews() {
    try {
        state.cachedFiles = await getAllFiles();
        state.middlemanOffline = false;
    } catch (err) {
        state.middlemanOffline = true;
        log.storage.warn("Middleman unreachable:", err.message);
    }
    renderExplorerTree();
    if (!settingsModal.classList.contains("hidden")) {
        renderSettingsModalFiles();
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
    settingsMsg.textContent = "";
    memoryEditor.value = JSON.stringify(getLlmMemory(), null, 2);
    memoryMsg.textContent = "";
    settingsModal.classList.remove("hidden");
    await syncAllFileViews();
    renderSettingsModalFiles();
    renderExplorerTree();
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
        if (state.activeController) state.activeController.abort();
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
        if (state.activeController) state.activeController.abort();
        const sess = getActiveSession();
        sess.messages = [];
        sess.updatedAt = Date.now();
        state.lastExactTokens = null;
        saveSessions();
        renderExplorerTree();
        renderActiveSessionChat();
        updateContextMeter();
    });

    document.getElementById("btn-stage").addEventListener("click", () => {
        if (stageWindow.classList.contains("hidden")) {
            stageWindow.classList.remove("hidden");
            bringToFront(stageWindow);
            stageTools.updateStageDimsDisplay();
            renderExplorerTree();
        } else {
            stageTools.closeStage();
        }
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

    btnPeekRun.addEventListener("click", async () => {
        if (!peekState.fileName) return;
        if (peekState.editing) {
            try {
                await writeTextFileToDB(peekState.fileName, peekEditor.value);
                peekPre.textContent = peekEditor.value;
                peekStatus.textContent = "Saved";
                await syncAllFileViews();
            } catch (err) {
                peekStatus.textContent = `Save failed: ${err.message}`;
                return;
            }
        }
        try { await stageTools.renderStage({ file: peekState.fileName, title: peekState.fileName }); }
        catch (err) { appendSystemMessage(`Run failed: ${err.message}`, true); }
    });

    btnPeekEdit.addEventListener("click", () => {
        if (!peekState.isText) return;
        peekState.editing = !peekState.editing;
        peekEditor.classList.toggle("hidden", !peekState.editing);
        btnPeekSave.classList.toggle("hidden", !peekState.editing);
        btnPeekEdit.textContent = peekState.editing ? "View" : "Edit";
        if (peekState.editing) {
            peekPre.classList.add("hidden");
            peekMarkdown.classList.add("hidden");
            peekEditor.focus();
        } else {
            showPeekTextView();
        }
    });

    btnPeekMd.addEventListener("click", () => {
        peekState.showSource = !peekState.showSource;
        btnPeekMd.textContent = peekState.showSource ? "Rendered" : "Source";
        showPeekTextView();
    });

    btnPeekSave.addEventListener("click", async () => {
        if (!peekState.fileName) return;
        try {
            await writeTextFileToDB(peekState.fileName, peekEditor.value);
            peekPre.textContent = peekEditor.value;
            peekStatus.textContent = `Saved ${formatShortTime(Date.now())}`;
            await syncAllFileViews();
        } catch (err) {
            peekStatus.textContent = `Error: ${err.message}`;
        }
    });

    peekEditor.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            btnPeekSave.click();
        }
    });

    document.getElementById("btn-peek-reload").addEventListener("click", () => {
        if (peekState.fileName) openFilePeek(peekState.fileName);
    });

    document.getElementById("btn-peek-close").addEventListener("click", closeFilePeek);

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

    document.getElementById("btn-save-settings").addEventListener("click", () => {
        saveSettings({
            endpoint: cfgEndpoint.value.trim() || defaultEndpoint(),
            model: cfgModel.value.trim() || "local-rado",
            ctxLimit: Math.max(1024, Number(cfgCtx.value) || 32768)
        });
        updateContextMeter();
        settingsMsg.textContent = "Saved.";
    });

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

    btnExplorer.addEventListener("click", () => setExplorerOpen(explorerSidebar.classList.contains("hidden")));
    document.getElementById("btn-close-explorer").addEventListener("click", () => setExplorerOpen(false));
    document.getElementById("btn-refresh-files").addEventListener("click", () => syncAllFileViews());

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
    makeWindowDraggable(peekWindow, peekHeader);

    // Ctrl/Cmd-A inside a floating window selects only that window's body, not the whole page.
    const floatingBodies = [
        { winEl: stageWindow, bodyEl: stageBody },
        { winEl: peekWindow, bodyEl: peekBody }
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
        onLogFlush: (lines) => {
            if (peekState.fileName === stageTools.STAGE_LOG_FILE && !peekWindow.classList.contains("hidden") && !peekState.editing) {
                peekPre.textContent = lines.join("\n");
                peekBody.scrollTop = peekBody.scrollHeight;
            }
        }
    });

    const expPref = localStorage.getItem(KEYS.explorerOpen);
    setExplorerOpen(expPref !== "0");
    bindEvents();
    renderActiveSessionChat();
    updateContextMeter();
    renderExplorerTree();
    syncAllFileViews();
    watchWorkspaceFiles(() => syncAllFileViews());
    log.system.info(`RADo Modular Frontend ready (${TOOLS.length} tools loaded). Type dbg.help() for logger commands.`);
}

init();
