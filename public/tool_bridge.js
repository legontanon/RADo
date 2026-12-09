// Runs browser-only tools (sandbox, Stage window, memory, ...) on behalf of the server-side agent loop.
import { log } from "./logger.js";
import { on } from "./events.js";
import { getToolHandler } from "./tool_registry.js";
import { clientId, postToolResult } from "./chat_api.js";

const running = new Map(); // call_id -> AbortController
let stageTouched = false;

on("stage:updated", () => { stageTouched = true; });

// True once if the Stage window changed since the last call; the prompt keeps focus out of its way.
export function takeStageTouched() {
    const touched = stageTouched;
    stageTouched = false;
    return touched;
}

// Only the executor the server picked runs the call. The result is posted back; it is dropped if the call was cancelled.
export async function handleToolRequest(ev) {
    if (ev.executor !== clientId) return;
    const controller = new AbortController();
    running.set(ev.call_id, controller);
    let result;
    try {
        const handler = getToolHandler(ev.name);
        if (!handler) {
            result = `Error: Unknown tool "${ev.name}".`;
        } else {
            const args = ev.arguments ? JSON.parse(ev.arguments) : {};
            log.tools.debug(`Calling ${ev.name}`, args);
            result = String(await handler(args, { depth: ev.depth || 0, sessionId: ev.session, signal: controller.signal }) ?? "");
        }
    } catch (err) {
        log.tools.error(`Tool ${ev.name} failed:`, err);
        result = `Error executing ${ev.name}: ${err?.message || String(err)}`;
    } finally {
        running.delete(ev.call_id);
    }
    if (controller.signal.aborted) return;
    try {
        await postToolResult(ev.call_id, result);
    } catch (err) {
        log.tools.warn(`Could not deliver the result of ${ev.name}:`, err);
    }
}

export function cancelTool(callId) {
    running.get(callId)?.abort();
}
