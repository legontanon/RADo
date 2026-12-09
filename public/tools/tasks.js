// Client tool: run a Python script in the server-side task sandbox and wait for its result.
import { apiJson } from "../api.js";
import { capToolOutput } from "../tool_output.js";

const POLL_MS = 1000;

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

function formatResult(res) {
    const parts = [
        `status: ${res.timed_out ? "timed out" : res.ok ? "ok" : "failed"}`,
        `exit_code: ${res.exit_code}`,
        `duration_ms: ${res.duration_ms}`
    ];
    if (res.error) parts.push(`error: ${res.error}`);
    if (res.stdout) parts.push(`--- stdout${res.stdout_truncated ? " (truncated)" : ""} ---\n${res.stdout}`);
    if (res.stderr) parts.push(`--- stderr${res.stderr_truncated ? " (truncated)" : ""} ---\n${res.stderr}`);
    return parts.join("\n");
}

export const handlers = {
    async run_python_task(args, ctx) {
        const body = { code: args.code };
        if (args.timeout_s) body.timeout_s = args.timeout_s;
        const started = await apiJson("/api/tasks/run", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: ctx.signal
        });
        const id = started.id;
        const deadline = Date.now() + ((args.timeout_s || 30) + 15) * 1000;
        while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, POLL_MS));
            const res = await apiJson(`/api/tasks/result?id=${encodeURIComponent(id)}`, { signal: ctx.signal });
            if (res.status !== "running") return await capToolOutput(`task ${id}\n` + formatResult(res), "python_task");
        }
        return `task ${id} is still running. Check later with the Tasks panel (id: ${id}).`;
    }
};
