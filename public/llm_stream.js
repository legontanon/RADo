// SSE streaming client for the OpenAI-style /v1/chat/completions endpoint.
import { log } from "./logger.js";
import { generateId } from "./util.js";
import { getSettings } from "./settings.js";
import { createThinkParser } from "./think_stream.js";

export async function callLlmStream(messages, { signal, onDelta, tools }) {
    const cfg = getSettings();
    const body = {
        model: cfg.model,
        messages,
        tools,
        tool_choice: "auto",
        stream: true,
        stream_options: { include_usage: true },
        ...cfg.sampling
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

    log.api.info("Stream done", {
        finishReason,
        contentChars: fullContent.length,
        reasoningChars: fullReasoning.length,
        toolCalls: toolCalls.map((t) => t.function.name),
        completionTokens: usage?.completion_tokens
    });
    if (!fullContent && !toolCalls.length) {
        log.api.warn("Empty completion (no content, no tool calls): likely immediate EOS or tool-call parse miss (check llama-server --jinja)", { finishReason, reasoningChars: fullReasoning.length });
    } else if (!toolCalls.length && /<tool_call>|<function=|"name"\s*:\s*"/.test(fullContent)) {
        log.api.warn("Content looks like an unparsed tool call (missing --jinja?)", fullContent.slice(0, 300));
    }

    return { content: fullContent, reasoning: fullReasoning, toolCalls, finishReason, usage };
}
