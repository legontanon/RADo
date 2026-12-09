// Detects a model stuck repeating tool calls within one agent run, and shrinks stale tool output in API payloads.

const MAX_BLOCKS = 2;
const MAX_SAME_CALL = 4;
const STUB_MIN_CHARS = 500;
const STUB_PREVIEW_CHARS = 100;

function digest(text) {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return `${text.length}:${h}`;
}

// Preview made of whole lines only, so a cut-off name or path can't be mistaken for a real one.
export function wholeLinePreview(text, limit) {
    const lines = [];
    let used = 0;
    for (const line of text.split("\n")) {
        const clean = line.trim();
        if (!clean) continue;
        if (used + clean.length > limit) break;
        lines.push(clean);
        used += clean.length + 3;
    }
    return lines.join(" | ");
}

export function callSignature(name, rawArgs) {
    let args = rawArgs || "";
    try { args = JSON.stringify(JSON.parse(rawArgs || "{}")); } catch { /* keep raw text */ }
    return `${name}\n${args}`;
}

export function createLoopGuard() {
    const history = []; // { sig, res } in execution order
    let blocks = 0;

    return {
        get tripped() { return blocks >= MAX_BLOCKS; },

        // Returns a message to use instead of running the call, or null to run it.
        check(sig) {
            const same = history.filter((h) => h.sig === sig);
            const sameResults = same.length >= 2 && same.every((h) => h.res === same[0].res);
            const n = history.length;
            const alternating = n >= 3
                && history[n - 3].sig === history[n - 1].sig
                && history[n - 2].sig === sig
                && sig !== history[n - 1].sig
                && history[n - 3].res === history[n - 1].res;
            if (sameResults || same.length >= MAX_SAME_CALL || alternating) {
                blocks++;
                return "Blocked by RADo: you are repeating tool calls that already ran and gave the same result. Do not call this again. Use the earlier result, try a different approach, or answer the user now.";
            }
            return null;
        },

        // Records an executed call; returns a note to append to the result when it repeats the previous outcome.
        record(sig, result) {
            const res = digest(result);
            const repeated = history.some((h) => h.sig === sig && h.res === res);
            history.push({ sig, res });
            return repeated
                ? "\n\n[RADo: this exact call returned this exact result before. Do not repeat it; use the result, change approach, or answer.]"
                : "";
        }
    };
}

// Replaces bulky tool results from earlier user turns with a one-line stub.
// The current turn stays untouched, so the prompt prefix stays stable for the server's KV cache.
export function stubOldToolResults(messages) {
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") { lastUser = i; break; }
    }
    return messages.map((m, i) => {
        if (m.role !== "tool" || i >= lastUser) return m;
        const text = String(m.content || "");
        if (text.length < STUB_MIN_CHARS) return m;
        const preview = wholeLinePreview(text, STUB_PREVIEW_CHARS);
        return { ...m, content: `[Earlier ${m._toolName || "tool"} output omitted to save context: ${text.length} chars, ${text.split("\n").length} lines. First lines: "${preview}"]` };
    });
}
