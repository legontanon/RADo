// Tool schemas for web_search & web_fetch. They run on the server (tools/chat_tools.py), not in the browser.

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
