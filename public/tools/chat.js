// Autonomous client tool collection: inter-chat spawning and task delegation.
import { state, createEmptySessionObject, saveSessions } from "../client_core.js";

export const MAX_DELEGATION_DEPTH = 3;

export const schemas = [
    {
        type: "function",
        function: {
            name: "create_chat",
            description: "Spawns a separate worker chat session for task delegation. If `initial_message` is provided, runs it immediately and returns its session_id and final reply.",
            parameters: {
                type: "object",
                properties: {
                    title: { type: "string", description: "Short title for the delegated chat." },
                    system_prompt: { type: "string", description: "Optional specialized instructions appended after the base system prompt." },
                    initial_message: { type: "string", description: "Optional initial task prompt to run right away." },
                    max_turns: { type: "integer", description: "Max tool-loop turns for the worker (1-12, default 6)." }
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "send_to_chat",
            description: "Sends a message to an existing chat session, runs its agent loop, and returns its final reply.",
            parameters: {
                type: "object",
                properties: {
                    session_id: { type: "string" },
                    message: { type: "string" },
                    max_turns: { type: "integer", description: "Max tool-loop turns (1-12, default 6)." }
                },
                required: ["session_id", "message"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "list_chats",
            description: "Lists all chat sessions (id, title, parentId, message count).",
            parameters: { type: "object", properties: {} }
        }
    },
    {
        type: "function",
        function: {
            name: "read_chat",
            description: "Reads recent messages from another chat session.",
            parameters: {
                type: "object",
                properties: {
                    session_id: { type: "string" },
                    tail_messages: { type: "integer", description: "Number of trailing messages (default 12)." }
                },
                required: ["session_id"]
            }
        }
    }
];

export const handlers = {
    async create_chat(args, ctx) {
        if ((ctx.depth || 0) >= MAX_DELEGATION_DEPTH) {
            return `Error: Maximum delegation depth (${MAX_DELEGATION_DEPTH}) reached.`;
        }
        const worker = createEmptySessionObject(args.title || "Delegated Task");
        worker.customTitle = Boolean(args.title);
        worker.parentId = ctx.sessionId;
        worker.systemPrompt = typeof args.system_prompt === "string" ? args.system_prompt.trim() : "";
        state.sessions.unshift(worker);
        saveSessions();
        ctx.renderExplorer?.();

        if (typeof args.initial_message === "string" && args.initial_message.trim()) {
            const reply = await ctx.runAgentLoop(worker, args.initial_message.trim(), {
                depth: (ctx.depth || 0) + 1,
                maxTurns: Math.max(1, Math.min(12, Number(args.max_turns) || 6)),
                signal: ctx.signal,
                renderToMainUI: false
            });
            return JSON.stringify({ session_id: worker.id, title: worker.title, reply });
        }
        return JSON.stringify({ session_id: worker.id, title: worker.title, status: "created" });
    },

    async send_to_chat(args, ctx) {
        if ((ctx.depth || 0) >= MAX_DELEGATION_DEPTH) {
            return `Error: Maximum delegation depth (${MAX_DELEGATION_DEPTH}) reached.`;
        }
        const targetId = String(args.session_id || "").trim();
        if (!targetId) return "Error: `session_id` is required.";
        if (targetId === ctx.sessionId) return "Error: A chat cannot send a delegated message to itself.";
        const target = state.sessions.find((s) => s.id === targetId);
        if (!target) return `Error: Session "${targetId}" not found.`;
        const reply = await ctx.runAgentLoop(target, String(args.message || ""), {
            depth: (ctx.depth || 0) + 1,
            maxTurns: Math.max(1, Math.min(12, Number(args.max_turns) || 6)),
            signal: ctx.signal,
            renderToMainUI: false
        });
        return JSON.stringify({ session_id: target.id, title: target.title, reply });
    },

    async list_chats() {
        return JSON.stringify(state.sessions.map((s) => ({
            id: s.id,
            title: s.title,
            parentId: s.parentId || null,
            messages: s.messages.length,
            active: s.id === state.activeSessionId
        })), null, 2);
    },

    async read_chat(args) {
        const target = state.sessions.find((s) => s.id === String(args.session_id || "").trim());
        if (!target) return `Error: Session "${args.session_id}" not found.`;
        const tail = Math.max(1, Math.min(50, Number(args.tail_messages) || 12));
        const slice = target.messages.slice(-tail).map((m) => ({
            role: m.role,
            content: typeof m.content === "string" && m.content.length > 1500
                ? m.content.slice(0, 1500) + "… [truncated]"
                : m.content,
            tool_calls: m.tool_calls ? m.tool_calls.map((t) => t.function?.name) : undefined
        }));
        return JSON.stringify({ session_id: target.id, title: target.title, messages: slice }, null, 2);
    }
};