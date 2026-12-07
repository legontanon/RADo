// Client tool: read the systemd user journal for a unit (default llama-server) via the Python middleman.
import { apiJson } from "../client_core.js";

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
                    lines: { type: "integer", description: "Number of recent lines, 1-2000 (default 200)." },
                    since: { type: "string", description: "Optional journalctl --since value, e.g. '1 hour ago' or '2026-12-07 00:00'." }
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
        const res = await apiJson(`/api/journal?${params}`, { signal: ctx.signal });
        return res.text?.trim() ? res.text : `No journal entries for unit ${res.unit}.`;
    }
};
