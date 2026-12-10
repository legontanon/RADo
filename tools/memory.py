"""
memory.py — Server-side LLM memory: a small key-value store with an append-only audit log.

Files, in --memory-dir (default: next to --workspace, outside the file jail):
  memory.json         current state: {"frozen", "frozen_sessions", "keys": {key: {value, locked, updated_at, updated_by}}}
  memory_audit.jsonl  one JSON object per write, delete, lock change, revert or blocked model attempt

The model writes through the save_memory / delete_memory tools (tools/chat_tools.py), recorded as actor "model".
Everything that arrives over HTTP is recorded as actor "user". Locked keys and frozen memory block the model only.

Endpoints:
  GET    /api/memory?session_id=      {frozen, total_chars, keys}
  PUT    /api/memory/<key>            {value, locked?}
  DELETE /api/memory/<key>
  PATCH  /api/memory/<key>/lock       {locked}
  GET    /api/memory/audit?key=&session_id=&actor=&limit=   newest first
  POST   /api/memory/revert           {event_id}  (restores the key to that event's old_value)
  POST   /api/memory/freeze           {frozen, session_id?}  (no session_id = every chat)
"""

import datetime
import json
import os
import secrets
import threading
import time
import urllib.parse
from pathlib import Path

from tools.chat_store import valid_id

STATE_FILE = "memory.json"
AUDIT_FILE = "memory_audit.jsonl"
PREFIX = "/api/memory/"
MAX_KEY_CHARS = 200
MAX_VALUE_CHARS = 100_000
AUDIT_DEFAULT_LIMIT = 50
AUDIT_MAX_LIMIT = 1000

_lock = threading.RLock()


def memory_dir(config: dict) -> Path:
    return Path(config.get("memory_dir") or config["workspace"].parent)


def check_key(key) -> str:
    if not isinstance(key, str) or not key.strip():
        raise ValueError("Memory `key` must be a non-empty string.")
    if len(key) > MAX_KEY_CHARS or any(ord(c) < 32 or ord(c) == 127 for c in key):
        raise ValueError(f"Memory `key` must be at most {MAX_KEY_CHARS} characters with no control characters.")
    return key


def _check_value(value) -> str:
    if not isinstance(value, str):
        raise ValueError("Memory `value` must be a string.")
    if len(value) > MAX_VALUE_CHARS:
        raise ValueError(f"Memory `value` exceeds {MAX_VALUE_CHARS} characters.")
    return value


def _load(config: dict) -> dict:
    path = memory_dir(config) / STATE_FILE
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"frozen": False, "frozen_sessions": [], "keys": {}}
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"Memory file {path} is unreadable: {exc}") from exc
    keys = raw.get("keys") if isinstance(raw, dict) else None
    if not isinstance(keys, dict) or not all(isinstance(e, dict) and isinstance(e.get("value"), str) for e in keys.values()):
        # Refuse rather than overwrite a file this module does not understand.
        raise RuntimeError(f"Memory file {path} has an unexpected format.")
    sessions = raw.get("frozen_sessions")
    return {
        "frozen": raw.get("frozen") is True,
        "frozen_sessions": [s for s in sessions if isinstance(s, str)] if isinstance(sessions, list) else [],
        "keys": keys,
    }


def _save(config: dict, state: dict) -> None:
    directory = memory_dir(config)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / STATE_FILE
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _event(action: str, key: str, actor: str, old: str | None, new: str | None, *, session_id: str | None = None,
           tool_call_id: str | None = None, reason: str | None = None) -> dict:
    ms = time.time_ns() // 1_000_000
    stamp = datetime.datetime.fromtimestamp(ms // 1000, datetime.timezone.utc).replace(microsecond=(ms % 1000) * 1000)
    return {
        "id": f"mem_{ms}_{secrets.token_hex(2)}",
        "ts": stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "action": action,
        "key": key,
        "actor": actor,
        "session_id": session_id,
        "tool_call_id": tool_call_id,
        "old_value": old,
        "new_value": new,
        "char_delta": len(new or "") - len(old or ""),
        "blocked": reason is not None,
        "reason": reason,
    }


def _append_audit(config: dict, event: dict) -> None:
    directory = memory_dir(config)
    directory.mkdir(parents=True, exist_ok=True)
    with open(directory / AUDIT_FILE, "a", encoding="utf-8") as f:
        f.write(json.dumps(event, ensure_ascii=False) + "\n")
        f.flush()
        os.fsync(f.fileno())


def _read_audit(config: dict) -> list[dict]:
    try:
        lines = (memory_dir(config) / AUDIT_FILE).read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []
    events = []
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue  # a damaged line must not hide the rest of the log
        if isinstance(ev, dict):
            events.append(ev)
    return events


def _block_reason(state: dict, key: str, actor: str, session_id: str | None) -> str | None:
    if actor != "model":
        return None
    if state["frozen"]:
        return "global_frozen"
    if session_id and session_id in state["frozen_sessions"]:
        return "session_frozen"
    if state["keys"].get(key, {}).get("locked"):
        return "key_locked"
    return None


def _write(config: dict, key: str, new: str | None, *, actor: str, action: str | None = None,
           session_id: str | None = None, tool_call_id: str | None = None, locked: bool | None = None) -> dict:
    """Sets `key` to `new` (None deletes it) and logs it. A blocked model attempt is logged and changes nothing."""
    with _lock:
        state = _load(config)
        entry = state["keys"].get(key)
        old = entry["value"] if entry else None
        if new is None and entry is None:
            raise FileNotFoundError(f'Memory key "{key}" not found.')
        reason = _block_reason(state, key, actor, session_id)
        event = _event("blocked" if reason else action or ("delete" if new is None else "set"), key, actor, old, new,
                       session_id=session_id, tool_call_id=tool_call_id, reason=reason)
        # The log is written first, so a change can never exist without its audit line.
        _append_audit(config, event)
        if reason:
            return event
        if new is None:
            del state["keys"][key]
        else:
            entry = entry or {"locked": False}
            entry.update(value=new, updated_at=event["ts"], updated_by=actor)
            if locked is not None and locked != bool(entry.get("locked")):
                entry["locked"] = locked
                _append_audit(config, _event("lock" if locked else "unlock", key, actor, new, new))
            state["keys"][key] = entry
        _save(config, state)
        return event


def set_value(config: dict, key: str, value: str, *, actor: str, session_id: str | None = None,
              tool_call_id: str | None = None, locked: bool | None = None) -> dict:
    """Creates or updates a key. Returns the audit event; `event["blocked"]` tells whether the model was refused."""
    return _write(config, check_key(key), _check_value(value), actor=actor, session_id=session_id,
                  tool_call_id=tool_call_id, locked=locked)


def delete_key(config: dict, key: str, *, actor: str, session_id: str | None = None, tool_call_id: str | None = None) -> dict:
    """Deletes a key. Raises FileNotFoundError when it does not exist."""
    return _write(config, check_key(key), None, actor=actor, session_id=session_id, tool_call_id=tool_call_id)


def set_lock(config: dict, key: str, locked: bool) -> dict:
    with _lock:
        state = _load(config)
        entry = state["keys"].get(check_key(key))
        if entry is None:
            raise FileNotFoundError(f'Memory key "{key}" not found.')
        event = _event("lock" if locked else "unlock", key, "user", entry["value"], entry["value"])
        _append_audit(config, event)
        entry["locked"] = locked
        _save(config, state)
        return event


def revert(config: dict, event_id: str) -> dict:
    """Restores a key to the `old_value` of an audit event (deleting it if that was null). Returns the new event."""
    with _lock:
        target = next((e for e in _read_audit(config) if e.get("id") == event_id), None)
        if target is None:
            raise FileNotFoundError(f'Audit event "{event_id}" not found.')
        key = check_key(target.get("key"))
        restored = target.get("old_value")
        if restored is not None:
            _check_value(restored)
        elif key not in _load(config)["keys"]:
            raise ValueError(f'Nothing to revert: memory key "{key}" is already absent.')
        return _write(config, key, restored, actor="user", action="revert")


def set_frozen(config: dict, frozen: bool, session_id: str | None = None) -> str:
    """Freezes or unfreezes model writes for one chat, or for all chats when `session_id` is None. Returns the scope."""
    with _lock:
        state = _load(config)
        if session_id is None:
            state["frozen"] = frozen
        else:
            sessions = [s for s in state["frozen_sessions"] if s != session_id]
            state["frozen_sessions"] = sessions + [session_id] if frozen else sessions
        _save(config, state)
        return "global" if session_id is None else "session"


def values(config: dict) -> dict[str, str]:
    """Plain {key: value} view, as the model sees it."""
    with _lock:
        return {k: e["value"] for k, e in _load(config)["keys"].items()}


def snapshot(config: dict, session_id: str | None = None) -> dict:
    with _lock:
        state = _load(config)
    in_session = bool(session_id) and session_id in state["frozen_sessions"]
    keys = {k: {"value": e["value"], "chars": len(e["value"]), "locked": bool(e.get("locked")),
                "updated_at": e.get("updated_at"), "updated_by": e.get("updated_by")}
            for k, e in state["keys"].items()}
    return {
        "frozen": state["frozen"] or in_session,
        "frozen_global": state["frozen"],
        "frozen_session": in_session,
        "total_chars": sum(e["chars"] for e in keys.values()),
        "keys": keys,
    }


def audit(config: dict, *, key: str | None = None, session_id: str | None = None, actor: str | None = None,
          limit: int = AUDIT_DEFAULT_LIMIT) -> list[dict]:
    """Audit events, newest first, optionally filtered."""
    with _lock:
        events = _read_audit(config)
    wanted = {name: v for name, v in (("key", key), ("session_id", session_id), ("actor", actor)) if v}
    out = []
    for ev in reversed(events):
        if all(ev.get(name) == v for name, v in wanted.items()):
            out.append(ev)
            if len(out) >= limit:
                break
    return out


# -----------------------------------------------------------------------------
# HTTP
# -----------------------------------------------------------------------------
def _key_from_path(path: str, suffix: str = "") -> str | None:
    """The percent-decoded <key> of /api/memory/<key><suffix>, or None when the path has another shape."""
    if not path.startswith(PREFIX) or not path.endswith(suffix):
        return None
    raw = path[len(PREFIX):len(path) - len(suffix)]
    if not raw or "/" in raw:
        return None
    return urllib.parse.unquote(raw)


def _first(qs: dict, name: str) -> str | None:
    return (qs.get(name) or [None])[0] or None


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    qs = urllib.parse.parse_qs(query_str)
    if path == "/api/memory":
        handler.send_json(200, snapshot(config, _first(qs, "session_id")))
        return True
    if path == "/api/memory/audit":
        try:
            limit = int(_first(qs, "limit") or AUDIT_DEFAULT_LIMIT)
        except ValueError:
            raise ValueError("`limit` must be an integer.")
        events = audit(config, key=_first(qs, "key"), session_id=_first(qs, "session_id"), actor=_first(qs, "actor"),
                       limit=max(1, min(AUDIT_MAX_LIMIT, limit)))
        handler.send_json(200, {"events": events})
        return True
    return False


def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    if path == "/api/memory/revert":
        event_id = handler.read_json_body().get("event_id")
        if not isinstance(event_id, str) or not event_id:
            raise ValueError("`event_id` is required.")
        event = revert(config, event_id)
        handler.send_json(200, {"ok": True, "key": event["key"], "restored": event["new_value"], "new_event_id": event["id"]})
        return True
    if path == "/api/memory/freeze":
        body = handler.read_json_body()
        frozen, session_id = body.get("frozen"), body.get("session_id")
        if not isinstance(frozen, bool):
            raise ValueError("`frozen` must be true or false.")
        if session_id is not None and not valid_id(session_id):
            raise ValueError("`session_id` must be a chat id.")
        handler.send_json(200, {"ok": True, "frozen": frozen, "scope": set_frozen(config, frozen, session_id)})
        return True
    return False


def handle_put(handler, path: str, query_str: str, config: dict) -> bool:
    key = _key_from_path(path)
    if key is None:
        return False
    body = handler.read_json_body()
    locked = body.get("locked")
    if locked is not None and not isinstance(locked, bool):
        raise ValueError("`locked` must be true or false.")
    event = set_value(config, key, body.get("value"), actor="user", locked=locked)
    handler.send_json(200, {"ok": True, "event_id": event["id"]})
    return True


def handle_delete(handler, path: str, query_str: str, config: dict) -> bool:
    key = _key_from_path(path)
    if key is None:
        return False
    handler.read_body()
    event = delete_key(config, key, actor="user")
    handler.send_json(200, {"ok": True, "event_id": event["id"]})
    return True


def handle_patch(handler, path: str, query_str: str, config: dict) -> bool:
    key = _key_from_path(path, "/lock")
    if key is None:
        return False
    locked = handler.read_json_body().get("locked")
    if not isinstance(locked, bool):
        raise ValueError("`locked` must be true or false.")
    set_lock(config, key, locked)
    handler.send_json(200, {"ok": True, "locked": locked})
    return True
