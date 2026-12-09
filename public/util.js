// util.js
// Small id, formatting, and file-type helpers.

export function generateId(prefix = "id") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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

export function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortTime(ts) {
    if (!ts) return "";
    try {
        return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch {
        return "";
    }
}

export function isHtmlFileName(name) {
    return /\.(html?|xhtml)$/i.test(String(name || ""));
}

export function isImageFile(rec) {
    const t = String(rec?.type || "").toLowerCase();
    const n = String(rec?.name || "").toLowerCase();
    return t.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|ico)$/i.test(n);
}

export function isTextFile(rec) {
    const t = String(rec?.type || "").toLowerCase();
    const n = String(rec?.name || "").toLowerCase();
    if (t.startsWith("text/") || t.includes("json") || t.includes("javascript") || t.includes("xml") || t.includes("svg")) {
        return true;
    }
    return /\.(txt|md|markdown|json|js|mjs|cjs|ts|tsx|jsx|html?|css|scss|py|sh|bash|yaml|yml|toml|ini|cfg|conf|env|log|csv|tsv|sql|xml|svg|c|cpp|h|hpp|rs|go|java)$/i.test(n);
}
