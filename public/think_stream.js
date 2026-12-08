// Streaming splitter for inline <think>…</think> reasoning inside delta.content.
// Two states (IN_CONTENT / IN_THINK). Tags are stripped; text goes to onContent or onReasoning.
// A tail of up to 8 chars is held back so tags split across SSE chunks (e.g. "</thi" + "nk>") are still caught.

// `enter` is false for self-closing tags, which are stripped without changing state.
const OPEN_TAGS = [
    { text: "<think>", enter: true },
    { text: "<think/>", enter: false },
    { text: "<think />", enter: false }
];
const CLOSE_TAGS = [{ text: "</think>", enter: true }];
const TAIL = 8; // longest tag (9 chars) minus one

export function createThinkParser({ onContent, onReasoning }) {
    let inThink = false;
    let buf = "";

    function emit(text) {
        if (!text) return;
        if (inThink) onReasoning?.(text);
        else onContent?.(text);
    }

    function earliestTag(tags) {
        let best = null;
        for (const tag of tags) {
            const idx = buf.indexOf(tag.text);
            if (idx !== -1 && (!best || idx < best.idx)) best = { idx, len: tag.text.length, toggle: tag.enter };
        }
        return best;
    }

    // Length of the buffer suffix that could still grow into one of `tags`.
    function partialTagLength(tags) {
        const max = Math.min(TAIL, buf.length);
        for (let n = max; n > 0; n--) {
            const suffix = buf.slice(buf.length - n);
            if (tags.some(({ text }) => text.length > n && text.startsWith(suffix))) return n;
        }
        return 0;
    }

    function drain() {
        while (buf) {
            const tags = inThink ? CLOSE_TAGS : OPEN_TAGS;
            const hit = earliestTag(tags);
            if (hit) {
                emit(buf.slice(0, hit.idx));
                buf = buf.slice(hit.idx + hit.len);
                if (hit.toggle) inThink = !inThink;
                continue;
            }
            const keep = partialTagLength(tags);
            emit(buf.slice(0, buf.length - keep));
            buf = buf.slice(buf.length - keep);
            return;
        }
    }

    return {
        push(chunk) {
            if (!chunk) return;
            buf += chunk;
            drain();
        },
        // Stream ended: a held-back partial tag was plain text after all.
        flush() {
            const rest = buf;
            buf = "";
            emit(rest);
        }
    };
}
