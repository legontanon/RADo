// Tool schema for the server-side Python task sandbox. It runs on the server (tools/chat_tools.py), not in the browser.

// Only offered to the LLM when the server reports this feature (started with --with-tasks).
export const feature = "tasks";

export const schemas = [
    {
        type: "function",
        function: {
            name: "run_python_task",
            description: "Runs a Python 3 script in the server-side sandbox (isolated interpreter, workspace-jailed file access, read-only journal via the `rado` helper module) and returns its stdout, stderr and exit code. Requires the server to be started with --with-tasks.",
            parameters: {
                type: "object",
                properties: {
                    code: { type: "string", description: "Complete Python source to execute. Print results to stdout." },
                    timeout_s: { type: "integer", description: "Max run time in seconds, 1-120 (default 30)." }
                },
                required: ["code"]
            }
        }
    }
];
