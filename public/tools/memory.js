// Autonomous client tool collection: persistent JSON memory in localStorage.
import { getLlmMemory, saveLlmMemory } from "../client_core.js";

export const schemas = [
    {
        type: "function",
        function: {
            name: "get_memory",
            description: "Reads one key or the entire LLM persistent JSON memory object.",
            parameters: {
                type: "object",
                properties: {
                    key: { type: "string", description: "Optional specific key to read." }
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "save_memory",
            description: "Saves or updates a key-value pair in persistent JSON memory.",
            parameters: {
                type: "object",
                properties: {
                    key: { type: "string" },
                    value: { type: "string" }
                },
                required: ["key", "value"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "delete_memory",
            description: "Deletes a key from persistent JSON memory.",
            parameters: {
                type: "object",
                properties: {
                    key: { type: "string" }
                },
                required: ["key"]
            }
        }
    }
];

export const handlers = {
    async get_memory(args) {
        const mem = getLlmMemory();
        if (args.key) {
            return args.key in mem ? JSON.stringify({ [args.key]: mem[args.key] }) : `Key "${args.key}" not found.`;
        }
        return JSON.stringify(mem, null, 2);
    },

    async save_memory(args) {
        if (!args.key) return "Error: `key` is required.";
        const mem = getLlmMemory();
        mem[String(args.key)] = String(args.value ?? "");
        saveLlmMemory(mem);
        return `Saved memory["${args.key}"].`;
    },

    async delete_memory(args) {
        if (!args.key) return "Error: `key` is required.";
        const mem = getLlmMemory();
        delete mem[String(args.key)];
        saveLlmMemory(mem);
        return `Deleted memory["${args.key}"].`;
    }
};
