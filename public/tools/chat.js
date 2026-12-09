// Tool schemas for spawning and talking to worker chats. They run on the server (tools/chats.py), not in the browser.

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
