"""
chat_store.py — Server-owned chat sessions, one JSON file per chat.

Sessions use the same shape the browser always used:
    {id, title, customTitle, parentId, systemPrompt, createdAt, updatedAt, messages: [...]}
Writes are atomic (temp file + rename) and happen after every change, so a crash or restart
loses at most the in-flight model turn.
"""

import json
import os
import re
import threading
import time
from pathlib import Path

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
INTERRUPTED_TOOL_RESULT = (
    "Interrupted: the server stopped before this tool call finished, so it may or may not have completed. "
    "Check the current state before repeating it."
)


def valid_id(value) -> bool:
    return isinstance(value, str) and bool(ID_RE.match(value))


def derive_title(text: str) -> str:
    clean = " ".join(str(text or "").split())
    if not clean:
        return "New Chat"
    return clean[:38] + "…" if len(clean) > 38 else clean


def normalize_session(raw: dict) -> dict:
    """Validates a client- or disk-supplied session and fills defaults. Raises ValueError when unusable."""
    if not isinstance(raw, dict):
        raise ValueError("Session must be an object.")
    if not valid_id(raw.get("id")):
        raise ValueError("Session `id` must be 1-80 characters of letters, digits, '_' or '-'.")
    messages = raw.get("messages", [])
    if not isinstance(messages, list) or not all(isinstance(m, dict) for m in messages):
        raise ValueError("Session `messages` must be a list of objects.")
    now = int(time.time() * 1000)
    sess = dict(raw)
    sess["title"] = str(raw.get("title") or "New Chat")
    sess["customTitle"] = bool(raw.get("customTitle"))
    parent = raw.get("parentId")
    sess["parentId"] = parent if valid_id(parent) else None
    sess["systemPrompt"] = raw.get("systemPrompt") if isinstance(raw.get("systemPrompt"), str) else ""
    sess["createdAt"] = raw.get("createdAt") if isinstance(raw.get("createdAt"), (int, float)) else now
    sess["updatedAt"] = raw.get("updatedAt") if isinstance(raw.get("updatedAt"), (int, float)) else now
    sess["messages"] = messages
    return sess


def repair_dangling_tool_calls(sess: dict, text: str = INTERRUPTED_TOOL_RESULT) -> int:
    """Appends a result for every assistant tool call that never got one. Returns how many were added."""
    msgs = sess["messages"]
    answered = {m.get("tool_call_id") for m in msgs if m.get("role") == "tool"}
    repaired = []
    for i, m in enumerate(msgs):
        if m.get("role") != "assistant" or not m.get("tool_calls"):
            continue
        missing = [tc for tc in m["tool_calls"] if tc.get("id") not in answered]
        if missing:
            repaired.append((i, missing))
    added = 0
    # Insert right after the group of tool results that follows the assistant message.
    for i, missing in reversed(repaired):
        j = i + 1
        while j < len(msgs) and msgs[j].get("role") == "tool":
            j += 1
        stubs = [{"role": "tool", "tool_call_id": tc.get("id"), "_toolName": (tc.get("function") or {}).get("name") or "tool",
                  "content": text} for tc in missing]
        msgs[j:j] = stubs
        added += len(stubs)
    return added


class ChatStore:
    def __init__(self, directory: Path):
        self.dir = directory
        self.lock = threading.RLock()
        self._sessions: dict[str, dict] = {}
        self.dir.mkdir(parents=True, exist_ok=True)
        self._load()

    def _load(self) -> None:
        for path in sorted(self.dir.glob("*.json")):
            try:
                sess = normalize_session(json.loads(path.read_text(encoding="utf-8")))
            except (OSError, ValueError):
                continue  # a corrupt file must not stop the server; it stays on disk untouched
            if sess["id"] != path.stem:
                continue
            if repair_dangling_tool_calls(sess):
                self._write(sess)
            self._sessions[sess["id"]] = sess

    def _write(self, sess: dict) -> None:
        path = self.dir / f"{sess['id']}.json"
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(sess, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)

    def get(self, sid: str) -> dict | None:
        """Live session object; callers hold self.lock while mutating it, then call put()."""
        return self._sessions.get(sid)

    def snapshot(self, sid: str) -> dict | None:
        with self.lock:
            sess = self._sessions.get(sid)
            return json.loads(json.dumps(sess)) if sess else None

    def list_snapshots(self) -> list[dict]:
        with self.lock:
            ordered = sorted(self._sessions.values(), key=lambda s: s.get("createdAt", 0), reverse=True)
            return json.loads(json.dumps(ordered))

    def put(self, sess: dict) -> None:
        with self.lock:
            self._sessions[sess["id"]] = sess
            self._write(sess)

    def delete(self, sid: str) -> bool:
        with self.lock:
            existed = self._sessions.pop(sid, None) is not None
            try:
                (self.dir / f"{sid}.json").unlink()
            except FileNotFoundError:
                pass
            return existed
