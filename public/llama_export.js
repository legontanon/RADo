// Converts RADo chats to the llama.cpp web UI export format: [{ conv, messages }].
// RADo chats are linear, so the message tree is a single chain hanging off a "root" message.
// Import keeps only the branch that ends at the conversation's current node.
import { generateId } from "./util.js";

function textOf(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((p) => (typeof p === "string" ? p : p?.text || "")).filter(Boolean).join("\n");
}

export function toLlamaConversation(sess) {
    const convId = sess.id;
    const base = typeof sess.createdAt === "number" ? sess.createdAt : Date.now();
    const rootId = `${convId}-root`;
    const root = { id: rootId, convId, type: "root", timestamp: base, role: "system", content: "", parent: null, thinking: "", children: [] };
    const messages = [root];
    let prev = root;

    (sess.messages || []).forEach((m, i) => {
        if (m.role !== "user" && m.role !== "assistant" && m.role !== "tool" && m.role !== "system") return;
        const out = {
            id: `${convId}-m${i}`,
            convId,
            type: "text",
            timestamp: typeof m.ts === "number" ? m.ts : base + i + 1,
            role: m.role,
            content: textOf(m.content),
            parent: prev.id,
            thinking: m._reasoning || "",
            children: []
        };
        if (m._reasoning) out.reasoningContent = m._reasoning;
        if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
            out.toolCalls = JSON.stringify(m.tool_calls);
        }
        if (m.role === "tool" && m.tool_call_id) out.toolCallId = m.tool_call_id;
        prev.children.push(out.id);
        messages.push(out);
        prev = out;
    });

    return {
        conv: {
            id: convId,
            name: sess.title || "New Chat",
            lastModified: typeof sess.updatedAt === "number" ? sess.updatedAt : base,
            currNode: prev.id
        },
        messages
    };
}

function download(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportSessionLlama(sess) {
    const name = (sess.title || sess.id).replace(/[^a-zA-Z0-9_-]+/g, "_");
    download(`${name}.llama.json`, [toLlamaConversation(sess)]);
}

function parseToolCalls(raw) {
    let calls = raw;
    if (typeof raw === "string") {
        try { calls = JSON.parse(raw); } catch { return []; }
    }
    if (!Array.isArray(calls)) return [];
    return calls
        .filter((tc) => tc && tc.id && tc.function?.name)
        .map((tc) => ({
            id: String(tc.id),
            type: "function",
            function: {
                name: tc.function.name,
                arguments: typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {})
            }
        }));
}

// Attached text/PDF files are inlined; images and audio cannot be represented and are dropped.
function contentWithExtras(m) {
    let text = textOf(m.content);
    for (const x of Array.isArray(m.extra) ? m.extra : []) {
        if ((x?.type === "textFile" || x?.type === "pdfFile") && typeof x.content === "string") {
            text += `${text ? "\n\n" : ""}[Attached file: ${x.name || "file"}]\n${x.content}`;
        }
    }
    return text;
}

// Messages from the root to conv.currNode (or the newest message when currNode is missing or unknown).
function activeBranch(conv, messages) {
    const byId = new Map(messages.map((m) => [m.id, m]));
    let node = byId.get(conv.currNode);
    if (!node) node = [...messages].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)).at(-1);
    const path = [];
    const seen = new Set();
    while (node && !seen.has(node.id)) {
        seen.add(node.id);
        path.push(node);
        node = byId.get(node.parent);
    }
    return path.reverse();
}

export function fromLlamaConversation(entry) {
    const conv = entry?.conv;
    if (!conv || !Array.isArray(entry.messages)) throw new Error("Not a llama.cpp conversation export.");
    const path = activeBranch(conv, entry.messages).filter((m) => m.type !== "root");

    let systemPrompt = "";
    if (path[0]?.role === "system") systemPrompt = contentWithExtras(path.shift());

    const messages = [];
    const toolNames = new Map();
    for (const m of path) {
        if (m.role === "user") {
            messages.push({ role: "user", content: contentWithExtras(m) });
        } else if (m.role === "assistant") {
            const out = { role: "assistant", content: contentWithExtras(m) };
            const reasoning = m.reasoningContent || m.thinking;
            if (reasoning) out._reasoning = reasoning;
            const calls = parseToolCalls(m.toolCalls);
            if (calls.length) out.tool_calls = calls;
            calls.forEach((tc) => toolNames.set(tc.id, tc.function.name));
            messages.push(out);
        } else if (m.role === "tool" && toolNames.has(m.toolCallId)) {
            messages.push({ role: "tool", tool_call_id: m.toolCallId, _toolName: toolNames.get(m.toolCallId), content: contentWithExtras(m) });
        }
    }

    // A tool call without a result (or a stripped result) would break the next request to the model.
    const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
    for (const m of messages) {
        if (!m.tool_calls) continue;
        m.tool_calls = m.tool_calls.filter((tc) => answered.has(tc.id));
        if (!m.tool_calls.length) delete m.tool_calls;
    }

    const first = path[0]?.timestamp;
    const updatedAt = typeof conv.lastModified === "number" ? conv.lastModified : Date.now();
    return {
        id: generateId("sess"),
        title: String(conv.name || "Imported chat"),
        customTitle: true,
        parentId: null,
        systemPrompt,
        createdAt: typeof first === "number" ? first : updatedAt,
        updatedAt,
        messages
    };
}

// Accepts one exported conversation or an array of them.
export function fromLlamaExport(data) {
    const entries = Array.isArray(data) ? data : [data];
    if (!entries.length) throw new Error("The file contains no conversations.");
    return entries.map(fromLlamaConversation);
}

export function pickAndReadJson() {
    return new Promise((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.onchange = async () => {
            const file = input.files?.[0];
            if (!file) return resolve(null);
            try { resolve(JSON.parse(await file.text())); } catch (err) { reject(new Error(`${file.name} is not valid JSON.`)); }
        };
        input.click();
    });
}
