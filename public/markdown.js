// Minimal, dependency-free Markdown → HTML renderer for File Peek.
// All source text is HTML-escaped before any markup is added, so raw HTML in a document is shown as text.

// Allow http(s), mailto, in-page anchors, and scheme-less relative URLs. Rejects javascript:, data:, etc.
const SAFE_HREF = /^(https?:|mailto:|#|[^:]*$)/i;

function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function safeHref(url) {
    return SAFE_HREF.test(url) ? url : null;
}

function renderInline(text) {
    const codes = [];
    let s = escapeHtml(text).replace(/`([^`]+)`/g, (_, code) => {
        codes.push(`<code>${code}</code>`);
        return `\u0000${codes.length - 1}\u0000`;
    });
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
        const href = safeHref(url);
        return href && /^https?:/i.test(href) ? `<img alt="${alt}" src="${href}">` : `[image: ${alt}]`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
        const href = safeHref(url);
        return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>` : m;
    });
    s = s.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => `<strong>${a ?? b}</strong>`);
    s = s.replace(/~~(.+?)~~/g, "<del>$1</del>");
    s = s.replace(/\*([^*\s][^*]*?)\*|(^|[^\w])_([^_\s][^_]*?)_(?!\w)/g,
        (m, a, pre, b) => (a !== undefined ? `<em>${a}</em>` : `${pre}<em>${b}</em>`));
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s*(```|~~~)/;
const QUOTE = /^\s*>\s?/;
const UL_ITEM = /^\s*[-*+]\s+/;
const OL_ITEM = /^\s*\d+[.)]\s+/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function splitRow(line) {
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function isBlockStart(line) {
    return HEADING.test(line) || HR.test(line) || FENCE.test(line) || QUOTE.test(line)
        || UL_ITEM.test(line) || OL_ITEM.test(line);
}

export function renderMarkdown(src) {
    const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];

        if (line.trim() === "") { i++; continue; }

        const fence = line.match(FENCE);
        if (fence) {
            const marker = fence[1];
            const body = [];
            i++;
            while (i < lines.length && !lines[i].trim().startsWith(marker)) body.push(lines[i++]);
            i++;
            out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
            continue;
        }

        const heading = line.match(HEADING);
        if (heading) {
            const level = heading[1].length;
            out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
            i++;
            continue;
        }

        if (HR.test(line)) {
            out.push("<hr>");
            i++;
            continue;
        }

        if (QUOTE.test(line)) {
            const quoted = [];
            while (i < lines.length && QUOTE.test(lines[i])) quoted.push(lines[i++].replace(QUOTE, ""));
            out.push(`<blockquote>${renderMarkdown(quoted.join("\n"))}</blockquote>`);
            continue;
        }

        if (UL_ITEM.test(line) || OL_ITEM.test(line)) {
            const ordered = OL_ITEM.test(line);
            const itemRe = ordered ? OL_ITEM : UL_ITEM;
            const items = [];
            while (i < lines.length && itemRe.test(lines[i])) {
                items.push(`<li>${renderInline(lines[i++].replace(itemRe, ""))}</li>`);
            }
            const tag = ordered ? "ol" : "ul";
            out.push(`<${tag}>${items.join("")}</${tag}>`);
            continue;
        }

        if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
            const head = splitRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
                rows.push(splitRow(lines[i++]));
            }
            const th = head.map((c) => `<th>${renderInline(c)}</th>`).join("");
            const tb = rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`).join("");
            out.push(`<table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table>`);
            continue;
        }

        const para = [];
        while (i < lines.length && lines[i].trim() !== "" && (para.length === 0 || !isBlockStart(lines[i]))) {
            para.push(lines[i++].trim());
        }
        out.push(`<p>${renderInline(para.join(" "))}</p>`);
    }

    return out.join("\n");
}

export function isMarkdownFileName(name) {
    return /\.(md|markdown)$/i.test(String(name || ""));
}
