// Agent loop: builds API messages, streams model turns, executes tool calls and records results.
import { log } from "./logger.js";
import { getSettings } from "./settings.js";
import { state, deriveSessionTitle, saveSessions, getActiveSession } from "./state.js";
import { callLlmStream } from "./llm_stream.js";
import { getTools, getSystemPrompt, getToolHandler } from "./tool_registry.js";
import { renderExplorerTree } from "./explorer.js";
import { on } from "./events.js";
import { renderActiveSessionChat, renderMessageCard, createStreamingCard, appendSystemMessage, scrollChatToBottom } from "./chat_view.js";
import { updateContextMeter } from "./sessions.js";
import { setBusyState, focusPrompt } from "./composer.js";
import { createLoopGuard, callSignature, stubOldToolResults } from "./loop_guard.js";
import { streamingSessions, runningSessions, generationNotices } from "./run_state.js";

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
            // Delegation is a request/response operation, so pass it explicitly rather than broadcast it.
            runAgentLoop
        });
    } catch (err) {
        log.tools.error(`Tool ${name} failed:`, err);
        return `Error executing ${name}: ${err?.message || String(err)}`;
    }
}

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
            apiMsgs.push({ role: "tool", tool_call_id: m.tool_call_id, content: m.content || "", _toolName: m._toolName });
        }
    }
    return stubOldToolResults(apiMsgs).map(({ _toolName, ...rest }) => rest);
}

export async function runAgentLoop(sess, userText, { depth = 0, maxTurns = 10, signal } = {}) {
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
    const guard = createLoopGuard();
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
            updateContextMeter();
        }

        if (res.toolCalls.length > 0) {
            for (const tc of res.toolCalls) {
                if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
                const sig = callSignature(tc.function?.name || "", tc.function?.arguments);
                let resultText = guard.check(sig);
                if (resultText === null) {
                    resultText = String(await executeToolCall(tc, { depth, sessionId: sess.id, signal }) ?? "");
                    resultText += guard.record(sig, resultText);
                } else {
                    log.chat.warn("Blocked repeated tool call", tc.function?.name);
                }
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
                    updateContextMeter();
                }
            }
            if (guard.tripped) {
                const notice = { text: "Stopped: the model kept repeating the same tool calls. Send a message to continue, ideally with a hint.", isError: true };
                generationNotices.set(sess.id, notice);
                if (sess.id === state.activeSessionId) appendSystemMessage(notice.text, notice.isError);
                break;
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

export function stopActiveGeneration() {
    if (state.activeController && state.generationSessionId === state.activeSessionId) state.activeController.abort();
}

export async function processUserMessage(text) {
    if (state.activeController) return;
    let stageUpdated = false;
    const sess = getActiveSession();
    const controller = new AbortController();
    state.activeController = controller;
    state.generationSessionId = sess.id;
    generationNotices.delete(sess.id);
    setBusyState();
    renderActiveSessionChat();
    renderExplorerTree();

    const unsubscribe = on("stage:updated", () => { stageUpdated = true; });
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
        unsubscribe();
        if (!stageUpdated) focusPrompt();
    }
}
