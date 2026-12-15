"""
chat_text.py — Python ports of the browser's stream/loop helpers (think_stream.js, loop_guard.js).

Used by the server-side agent loop in chats.py. Keep behavior aligned with the JS originals.
"""

import json
import zlib

MAX_BLOCKS = 2
MAX_SAME_CALL = 4
STUB_MIN_CHARS = 500
STUB_PREVIEW_CHARS = 100

# (text, enters_think_state); self-closing tags are stripped without changing state.
OPEN_TAGS = [("<think>", True), ("<think/>", False), ("<think />", False)]
CLOSE_TAGS = [("</think>", True)]
TAIL = 8  # longest tag (9 chars) minus one


class ThinkParser:
    """Splits inline <think>...</think> text from delta.content into content and reasoning callbacks."""

    def __init__(self, on_content, on_reasoning):
        self._on_content = on_content
        self._on_reasoning = on_reasoning
        self._in_think = False
        self._buf = ""

    def _emit(self, text: str) -> None:
        if not text:
            return
        (self._on_reasoning if self._in_think else self._on_content)(text)

    def _earliest(self, tags):
        best = None
        for text, enter in tags:
            idx = self._buf.find(text)
            if idx != -1 and (best is None or idx < best[0]):
                best = (idx, len(text), enter)
        return best

    def _partial_len(self, tags) -> int:
        for n in range(min(TAIL, len(self._buf)), 0, -1):
            suffix = self._buf[len(self._buf) - n:]
            if any(len(text) > n and text.startswith(suffix) for text, _ in tags):
                return n
        return 0

    def _drain(self) -> None:
        while self._buf:
            tags = CLOSE_TAGS if self._in_think else OPEN_TAGS
            hit = self._earliest(tags)
            if hit:
                idx, length, toggle = hit
                self._emit(self._buf[:idx])
                self._buf = self._buf[idx + length:]
                if toggle:
                    self._in_think = not self._in_think
                continue
            keep = self._partial_len(tags)
            self._emit(self._buf[:len(self._buf) - keep])
            self._buf = self._buf[len(self._buf) - keep:]
            return

    def push(self, chunk: str) -> None:
        if chunk:
            self._buf += chunk
            self._drain()

    def flush(self) -> None:
        rest, self._buf = self._buf, ""
        self._emit(rest)


def _digest(text: str) -> str:
    return f"{len(text)}:{zlib.crc32(text.encode('utf-8', 'replace'))}"


def whole_line_preview(text: str, limit: int) -> str:
    """Preview made of whole lines only, so a cut-off name or path can't be mistaken for a real one."""
    lines, used = [], 0
    for line in text.split("\n"):
        clean = line.strip()
        if not clean:
            continue
        if used + len(clean) > limit:
            break
        lines.append(clean)
        used += len(clean) + 3
    return " | ".join(lines)


def call_signature(name: str, raw_args) -> str:
    args = raw_args or ""
    try:
        args = json.dumps(json.loads(raw_args or "{}"), separators=(",", ":"), ensure_ascii=False)
    except (TypeError, ValueError):
        pass
    return f"{name}\n{args}"


class LoopGuard:
    """Detects a model stuck repeating tool calls within one agent run."""

    def __init__(self):
        self._history: list[tuple[str, str]] = []  # (signature, result digest) in execution order
        self._blocks = 0

    @property
    def tripped(self) -> bool:
        return self._blocks >= MAX_BLOCKS

    def check(self, sig: str):
        """Returns a message to use instead of running the call, or None to run it."""
        same = [h for h in self._history if h[0] == sig]
        same_results = len(same) >= 2 and all(h[1] == same[0][1] for h in same)
        h = self._history
        n = len(h)
        alternating = (
            n >= 3
            and h[n - 3][0] == h[n - 1][0]
            and h[n - 2][0] == sig
            and sig != h[n - 1][0]
            and h[n - 3][1] == h[n - 1][1]
        )
        if same_results or len(same) >= MAX_SAME_CALL or alternating:
            self._blocks += 1
            return ("Blocked by RADo: you are repeating tool calls that already ran and gave the same result. "
                    "Do not call this again. Use the earlier result, try a different approach, or answer the user now.")
        return None

    def record(self, sig: str, result: str) -> str:
        """Records an executed call; returns a note to append when it repeats the previous outcome."""
        res = _digest(result)
        repeated = any(s == sig and r == res for s, r in self._history)
        self._history.append((sig, res))
        return ("\n\n[RADo: this exact call returned this exact result before. Do not repeat it; "
                "use the result, change approach, or answer.]") if repeated else ""


def stub_old_tool_results(messages: list) -> list:
    """Replaces bulky tool results from earlier user turns with a one-line stub; the current turn stays untouched."""
    last_user = -1
    for i in range(len(messages) - 1, -1, -1):
        if messages[i].get("role") == "user":
            last_user = i
            break
    out = []
    for i, m in enumerate(messages):
        if m.get("role") != "tool" or i >= last_user:
            out.append(m)
            continue
        text = str(m.get("content") or "")
        if len(text) < STUB_MIN_CHARS:
            out.append(m)
            continue
        preview = whole_line_preview(text, STUB_PREVIEW_CHARS)
        stub = (f"[Earlier {m.get('_toolName') or 'tool'} output omitted to save context: "
                f"{len(text)} chars, {len(text.split(chr(10)))} lines. First lines: \"{preview}\"]")
        stubbed = {**m, "content": stub}
        stubbed.pop("_tokens", None)  # that count was for the full output
        out.append(stubbed)
    return out
