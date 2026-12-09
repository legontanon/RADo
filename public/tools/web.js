// Autonomous client tool collection: web_search & web_fetch via middleman.py.
import { apiJson } from "../api.js";
import { capToolOutput } from "../tool_output.js";

export const schemas = [
    {
        type: "function",
        function: {
            name: "web_search",
            description: "Searches the web via DuckDuckGo through the Python middleman.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string" },
                    max_results: { type: "integer", description: "1-15 (default 8)." }
                },
                required: ["query"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "web_fetch",
            description: "Fetches a public HTTP/HTTPS URL via the Python middleman and extracts readable text and links.",
            parameters: {
                type: "object",
                properties: {
                    url: { type: "string" },
                    max_chars: { type: "integer", description: "Default 16000 (max 60000)." },
                    raw: { type: "boolean", description: "If true, return raw response body instead of HTML-to-text." }
                },
                required: ["url"]
            }
        }
    }
];

export const handlers = {
    async web_search(args, ctx) {
        const res = await apiJson("/api/web/search", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: args.query, max_results: args.max_results }),
            signal: ctx.signal
        });
        if (!res.results?.length) return `No results found for "${res.query}".`;
        return await capToolOutput(res.results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join("\n\n"), "web_search");
    },

    async web_fetch(args, ctx) {
        const res = await apiJson("/api/web/fetch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: args.url, max_chars: args.max_chars, raw: args.raw }),
            signal: ctx.signal
        });
        const linksText = res.links?.length
            ? "\n\nLinks:\n" + res.links.slice(0, 15).map((l) => `- ${l.text || l.url}: ${l.url}`).join("\n")
            : "";
        return await capToolOutput(`URL: ${res.url} (HTTP ${res.status})\nTitle: ${res.title || "(none)"}\n\n${res.content || ""}${linksText}`, "web_fetch");
    }
};
