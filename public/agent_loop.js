// Sending and stopping. The agent loop itself runs on the server (tools/chats.py); this only starts and stops runs.
// Everything the run produces arrives through chat_sync.js.
import { log } from "./logger.js";
import { getSettings } from "./settings.js";
import { state, getActiveSession } from "./state.js";
import { getTools, getSystemPrompt } from "./tool_registry.js";
import { renderActiveSessionChat, appendSystemMessage } from "./chat_view.js";
import { setBusyState } from "./composer.js";
import { runningSessions, generationNotices } from "./run_state.js";
import { sendChat, stopChat } from "./chat_api.js";
import { flushSessions } from "./chat_sync.js";
import { takeStageTouched } from "./tool_bridge.js";

export function stopActiveGeneration() {
    const id = state.activeSessionId;
    if (!runningSessions.has(id)) return;
    stopChat(id).catch((err) => appendSystemMessage(`Could not stop the chat: ${err.message}`, true));
}

export async function processUserMessage(text) {
    const sess = getActiveSession();
    if (runningSessions.has(sess.id)) return;
    const cfg = getSettings();
    generationNotices.delete(sess.id);
    takeStageTouched();
    renderActiveSessionChat();
    try {
        // The server must hold the latest copy of the chat before it starts working on it.
        await flushSessions();
        await sendChat({
            session: sess.id,
            text,
            model: cfg.model,
            ...(cfg.reasoningEffort ? { reasoning_effort: cfg.reasoningEffort } : {}),
            sampling: cfg.sampling,
            max_turns: cfg.maxTurns,
            max_tokens: cfg.maxTokens,
            max_tool_output: cfg.maxToolOutput,
            system_prompt: getSystemPrompt(cfg.systemMessage),
            tools: getTools()
        });
    } catch (err) {
        log.api.error("Request failed:", err);
        const notice = { text: `Request failed: ${err?.message || String(err)}`, isError: true };
        generationNotices.set(sess.id, notice);
        if (sess.id === state.activeSessionId) appendSystemMessage(notice.text, notice.isError);
        setBusyState();
    }
}
