// Client tool: read the systemd user journal for a unit (default llama-server) via the Python middleman.
import { apiJson } from "../api.js";
import { capToolOutput } from "../tool_output.js";

export const schemas = [
    {
        type: "function",
        function: {
            name: "sysjournal_read",
            description: "Reads recent systemd user journal entries for a unit (read-only). Use to diagnose llama-server or other service problems.",
            parameters: {
                type: "object",
                properties: {
                    unit: { type: "string", description: "Unit name without .service. Must be one of the units configured on the server (default: the first configured unit, usually llama-server)." },
                    lines: { type: "integer", description: "Max lines to return, 1-2000 (default 200). The newest matches are kept; total_matches reports the full count." },
                    since: { type: "string", description: "Optional journalctl --since value, e.g. '1 hour ago' or '2026-12-07 00:00'." },
                    priority: { type: "string", enum: ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"], description: "Minimum severity. Use 'warning' to skip routine info lines (e.g. llama.cpp timing spam)." },
                    grep: { type: "string", description: "Optional regex (Python syntax); only lines matching it are returned (max 200 chars), e.g. 'CUDA|OOM|failed'." },
                    ignore_case: { type: "boolean", description: "Make grep case-insensitive (default false)." },
                    mode: { type: "string", enum: ["lines", "count"], description: "'lines' (default) returns text. 'count' returns only total, by_unit, and a 5-line sample, which is cheap for health checks." }
                }
            }
        }
    }
];

export const handlers = {
    async sysjournal_read(args, ctx) {
        const params = new URLSearchParams();
        if (args.unit) params.set("unit", args.unit);
        if (args.lines) params.set("lines", String(args.lines));
        if (args.since) params.set("since", args.since);
        if (args.priority) params.set("priority", args.priority);
        if (args.grep) params.set("grep", args.grep);
        if (args.ignore_case) params.set("ignore_case", "1");
        if (args.mode) params.set("mode", args.mode);
        const res = await apiJson(`/api/journal?${params}`, { signal: ctx.signal });
        if ("total" in res) {
            return JSON.stringify({ unit: res.unit, total: res.total, by_unit: res.by_unit, sample: res.sample });
        }
        if (!res.text?.trim()) return `No matching journal entries for unit ${res.unit}.`;
        const header = res.truncated ? `[showing last ${res.lines} of ${res.total_matches} matches]\n` : "";
        return await capToolOutput(header + res.text, "sysjournal");
    }
};
