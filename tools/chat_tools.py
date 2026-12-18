"""
chat_tools.py — Executes the API-backed LLM tools on the server for the server-side agent loop.

These tools are thin wrappers over the existing /api/* modules. A loopback shim stands in for the
HTTP handler, so path jailing, SSRF checks and validation are exactly what a browser request gets.
Result text matches what the browser-side handlers used to return.
"""

import json
import re
import threading
import time
import urllib.parse
import zlib

from tools import commands as tool_commands
from tools import files as tool_files
from tools import gdb as tool_gdb
from tools import memory as tool_memory
from tools import sysjournal as tool_sysjournal
from tools import tasks as tool_tasks
from tools import trace as tool_trace
from tools import web as tool_web
from tools.jail import JailError


class ToolError(Exception):
    """A tool failed; the message becomes `Error executing <tool>: <message>` in the chat."""


class StopRequested(Exception):
    """The user stopped the run."""


class _Shim:
    """Minimal stand-in for MiddlemanHandler as used by the tool modules' JSON endpoints."""

    def __init__(self, body: dict | None = None):
        self.headers: dict = {}
        self._body = json.dumps(body or {}).encode("utf-8")
        self.status: int | None = None
        self.payload: dict = {}

    def read_body(self) -> bytes:
        return self._body

    def read_json_body(self) -> dict:
        return json.loads(self._body.decode("utf-8"))

    def send_json(self, status: int, payload: dict) -> None:
        self.status, self.payload = status, payload


def _call(module, method: str, path: str, config: dict, *, query: str = "", body: dict | None = None) -> dict:
    shim = _Shim(body)
    fn = module.handle_post if method == "POST" else module.handle_get
    try:
        handled = fn(shim, path, query, config)
    except (JailError, FileNotFoundError, ValueError) as exc:
        raise ToolError(str(exc)) from exc
    except Exception as exc:
        raise ToolError(f"Internal error: {exc}") from exc
    if not handled or shim.status is None:
        raise ToolError(f"Endpoint unavailable: {path}")
    if shim.status >= 400:
        raise ToolError(shim.payload.get("error") or f"HTTP {shim.status}")
    return shim.payload


def format_bytes(n) -> str:
    n = n if isinstance(n, (int, float)) else 0
    if n < 1024:
        return f"{int(n)} B"
    if n < 1024 * 1024:
        return f"{n / 1024:.1f} KB"
    return f"{n / (1024 * 1024):.2f} MB"


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _name_arg(args: dict) -> str | None:
    name = args.get("name")
    return name.strip() if isinstance(name, str) and name.strip() else None


def _drop_none(d: dict) -> dict:
    return {k: v for k, v in d.items() if v is not None}


SPILL_SLUG_MAX = 80


def _crc(text: str) -> str:
    return f"{zlib.crc32(text.encode('utf-8', 'replace')):08x}"


def spill_name(tool: str, *parts) -> str:
    """Workspace path for a tool's oversized output, derived from the arguments of the call.

    The same call always maps to the same file, so repeating it gives an identical result and a
    name the model remembers, or rebuilds from its own arguments, stays valid.
    """
    key = "-".join(str(p) for p in parts if p)
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", key).strip("-")
    if len(slug) > SPILL_SLUG_MAX or not slug:
        # A cut slug can match another call's; the checksum of the whole key keeps them apart.
        slug = f"{slug[:SPILL_SLUG_MAX].rstrip('-')}-{_crc(key)}".lstrip("-")
    return f"outputs/{tool}--{slug}.txt"


def cap_tool_output(text: str, name: str, config: dict, limit: int, changed: list | None = None) -> str:
    """Keeps large tool output out of the chat context: over the limit it is saved as `name` (see spill_name)."""
    if len(text) <= limit:
        return text
    lines = len(text.split("\n"))
    try:
        rec = _call(tool_files, "POST", "/api/files/write", config, body={"name": name, "content": text, "type": "text/plain"})
        if changed is not None:
            changed.append(rec["name"])
        return (f"Output exceeded the inline limit ({limit} chars) and was saved to \"{rec['name']}\" "
                f"({rec['size']} bytes, {len(text)} chars, {lines} lines). "
                "Read it in slices with read_user_file (start_line/end_line) only if needed.")
    except ToolError as exc:
        return f"{text[:limit]}\n... [truncated {len(text) - limit} chars; saving to outputs/ failed: {exc}]"


# -----------------------------------------------------------------------------
# File tools
# -----------------------------------------------------------------------------
def _list_user_files(args, ctx):
    files = _call(tool_files, "GET", "/api/files", ctx["config"]).get("files") or []
    if not files:
        return "Workspace is empty."
    return "\n".join(f"{f['name']} ({format_bytes(f.get('size'))})" for f in files)


def _read_user_file(args, ctx):
    name = _name_arg(args)
    if not name:
        return "Error: `name` is required."
    start, end = args.get("start_line"), args.get("end_line")
    start = start if _is_int(start) else None
    end = end if _is_int(end) else None
    params = {"name": name}
    if start is not None or end is not None:
        if start is not None:
            params["start_line"] = start
        if end is not None:
            params["end_line"] = end
        if isinstance(args.get("max_chars"), (int, float)) and not isinstance(args.get("max_chars"), bool):
            params["max_chars"] = args["max_chars"]
    else:
        try:
            offset = max(0, int(args.get("offset") or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            max_chars = max(1, int(args.get("max_chars") or 24000))
        except (TypeError, ValueError):
            max_chars = 24000
        params.update(offset=offset, max_chars=max_chars)
    data = _call(tool_files, "GET", "/api/files/read", ctx["config"], query=urllib.parse.urlencode(params))
    if data.get("mode") == "lines" and data["start_line"] > data["end_line"]:
        meta = (f"[{data['name']} empty: start_line {data['start_line']} is beyond line {data['end_line']} "
                f"(file has {data['total_lines']} lines, {data['total_chars']} chars)]")
    elif data.get("mode") == "lines":
        nxt = f"; next_line={data['next_line']}" if data.get("next_line") else ""
        meta = f"[{data['name']} lines {data['start_line']}-{data['end_line']} of {data['total_lines']} ({data['total_chars']} chars){nxt}]"
    else:
        content = data.get("content") or ""
        nxt = f"; next_offset={data['next_offset']}" if data.get("next_offset") else ""
        meta = f"[{data['name']} offset {data['offset']}..{data['offset'] + len(content)} of {data['total_chars']} chars ({data['total_lines']} lines){nxt}]"
    return f"{meta}\n{data.get('content') or ''}"


def _write_user_file(args, ctx):
    name = _name_arg(args)
    if not name:
        return "Error: `name` is required."
    if not isinstance(args.get("content"), str):
        return "Error: `content` must be a string."
    rec = _call(tool_files, "POST", "/api/files/write", ctx["config"],
                body=_drop_none({"name": name, "content": args["content"], "type": args.get("type")}))
    ctx["changed"].append(rec["name"])
    return f"Wrote \"{rec['name']}\" ({format_bytes(rec['size'])})."


def _patch_user_file(args, ctx):
    name = _name_arg(args)
    if not name:
        return "Error: `name` is required."
    res = _call(tool_files, "POST", "/api/files/patch", ctx["config"],
                body=_drop_none({"name": name, "find": args.get("find"), "replace": args.get("replace"),
                                 "replace_all": bool(args.get("replace_all"))}))
    ctx["changed"].append(res["name"])
    return f"Patched \"{res['name']}\" ({res['replacements']} replacement(s), {format_bytes(res['size'])})."


def _sed_user_file(args, ctx):
    name = _name_arg(args)
    if not name:
        return "Error: `name` is required."
    if not isinstance(args.get("ops"), list):
        return "Error: `ops` must be an array."
    dry_run = args.get("dry_run") is not False
    res = _call(tool_files, "POST", "/api/files/sed", ctx["config"],
                body={"name": name, "ops": args["ops"], "dry_run": dry_run})
    if not res.get("dry_run") and res.get("changed"):
        ctx["changed"].append(res["name"])
    parts = []
    if res.get("printed"):
        parts.append(f"{res['printed']}{'[printed output truncated]' + chr(10) if res.get('printed_truncated') else ''}")
    if not res.get("changed"):
        parts.append(f"No changes to \"{res['name']}\" ({res['ops_applied']} op(s) applied).")
    elif res.get("dry_run"):
        parts.append(f"Dry run for \"{res['name']}\" ({res['ops_applied']} op(s)); nothing written. "
                     f"Call again with dry_run=false to apply.\n{res.get('diff')}{chr(10) + '[diff truncated]' if res.get('diff_truncated') else ''}")
    else:
        parts.append(f"Applied {res['ops_applied']} op(s) to \"{res['name']}\" ({format_bytes(res['size'])}).")
    return "\n".join(parts)


def _append_user_file(args, ctx):
    name = _name_arg(args)
    if not name:
        return "Error: `name` is required."
    res = _call(tool_files, "POST", "/api/files/append", ctx["config"], body=_drop_none({"name": name, "content": args.get("content")}))
    ctx["changed"].append(res["name"])
    return f"Appended {res['appended_chars']} chars to \"{res['name']}\" (total {format_bytes(res['size'])})."


def _rename_user_file(args, ctx):
    res = _call(tool_files, "POST", "/api/files/rename", ctx["config"],
                body=_drop_none({"old_name": args.get("old_name"), "new_name": args.get("new_name")}))
    ctx["changed"] += [n for n in (args.get("old_name"), res["name"]) if isinstance(n, str)]
    return f"Renamed to \"{res['name']}\"."


def _delete_user_file(args, ctx):
    res = _call(tool_files, "POST", "/api/files/delete", ctx["config"], body=_drop_none({"name": args.get("name")}))
    ctx["changed"].append(res["deleted"])
    return f"Deleted \"{res['deleted']}\"."


def _make_user_dir(args, ctx):
    res = _call(tool_files, "POST", "/api/files/mkdir", ctx["config"], body=_drop_none({"name": args.get("name")}))
    ctx["changed"].append(res["name"])
    return f"Created directory \"{res['name']}\"."


def _remove_user_dir(args, ctx):
    res = _call(tool_files, "POST", "/api/files/rmdir", ctx["config"],
                body=_drop_none({"name": args.get("name"), "force": bool(args.get("force"))}))
    ctx["changed"].append(res["deleted"])
    return f"Removed directory \"{res['deleted']}\"."


def _backup_user_file(args, ctx):
    res = _call(tool_files, "POST", "/api/files/backup", ctx["config"],
                body={"name": args.get("name"), "label": args.get("label") or ""})
    ctx["changed"].append(res["name"])
    return f"Backed up to \"{res['name']}\" ({format_bytes(res['size'])})."


# -----------------------------------------------------------------------------
# Web, journal, tasks
# -----------------------------------------------------------------------------
def _web_search(args, ctx):
    res = _call(tool_web, "POST", "/api/web/search", ctx["config"],
                body=_drop_none({"query": args.get("query"), "max_results": args.get("max_results")}))
    if not res.get("results"):
        return f"No results found for \"{res.get('query')}\"."
    text = "\n\n".join(f"{i}. {r['title']}\n   {r['url']}\n   {r['snippet']}" for i, r in enumerate(res["results"], 1))
    return cap_tool_output(text, spill_name("web_search", args.get("query")), ctx["config"], ctx["max_output"], ctx["changed"])


def _web_fetch(args, ctx):
    res = _call(tool_web, "POST", "/api/web/fetch", ctx["config"],
                body=_drop_none({"url": args.get("url"), "max_chars": args.get("max_chars"), "raw": args.get("raw")}))
    links = res.get("links") or []
    links_text = "\n\nLinks:\n" + "\n".join(f"- {l.get('text') or l.get('url')}: {l.get('url')}" for l in links[:15]) if links else ""
    text = f"URL: {res.get('url')} (HTTP {res.get('status')})\nTitle: {res.get('title') or '(none)'}\n\n{res.get('content') or ''}{links_text}"
    target = re.sub(r"^[a-z][a-z0-9+.-]*://", "", str(args.get("url") or "").strip(), flags=re.IGNORECASE)
    name = spill_name("web_fetch", target, "raw" if args.get("raw") else "")
    return cap_tool_output(text, name, ctx["config"], ctx["max_output"], ctx["changed"])


def _sysjournal_read(args, ctx):
    params = {}
    for key in ("unit", "since", "priority", "grep", "mode"):
        if args.get(key):
            params[key] = args[key]
    if args.get("lines"):
        params["lines"] = str(args["lines"])
    if args.get("ignore_case"):
        params["ignore_case"] = "1"
    res = _call(tool_sysjournal, "GET", "/api/journal", ctx["config"], query=urllib.parse.urlencode(params))
    if "total" in res:
        return json.dumps({"unit": res["unit"], "total": res["total"], "by_unit": res["by_unit"], "sample": res["sample"]})
    if not (res.get("text") or "").strip():
        return f"No matching journal entries for unit {res.get('unit')}."
    header = f"[showing last {res['lines']} of {res['total_matches']} matches]\n" if res.get("truncated") else ""
    name = spill_name("sysjournal_read", res.get("unit"), args.get("since"), args.get("priority"), args.get("grep"),
                      "i" if args.get("grep") and args.get("ignore_case") else "")
    return cap_tool_output(header + res["text"], name, ctx["config"], ctx["max_output"], ctx["changed"])


def _gdb_analyze(args, ctx):
    res = _call(tool_gdb, "POST", "/api/gdb", ctx["config"], body=args)
    core = str(args.get("core") or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = spill_name("gdb_analyze", core, *(args.get("commands") or []))
    return cap_tool_output(res["output"], name, ctx["config"], ctx["max_output"], ctx["changed"])


def _format_task(res: dict) -> str:
    parts = [
        f"status: {'timed out' if res.get('timed_out') else 'ok' if res.get('ok') else 'failed'}",
        f"exit_code: {res.get('exit_code')}",
        f"duration_ms: {res.get('duration_ms')}",
    ]
    if res.get("error"):
        parts.append(f"error: {res['error']}")
    if res.get("stdout"):
        parts.append(f"--- stdout{' (truncated)' if res.get('stdout_truncated') else ''} ---\n{res['stdout']}")
    if res.get("stderr"):
        parts.append(f"--- stderr{' (truncated)' if res.get('stderr_truncated') else ''} ---\n{res['stderr']}")
    return "\n".join(parts)


def _run_python_task(args, ctx):
    config = ctx["config"]
    if not config.get("with_tasks"):
        raise ToolError("The task sandbox is disabled (start the server with --with-tasks).")
    started = _call(tool_tasks, "POST", "/api/tasks/run", config,
                    body=_drop_none({"name": args.get("name"), "code": args.get("code"), "timeout_s": args.get("timeout_s") or None}))
    task_id, task_dir = started["id"], started["dir"]
    deadline = time.monotonic() + ((args.get("timeout_s") or 30) + 15)
    stop: threading.Event = ctx["stop"]
    while time.monotonic() < deadline:
        if stop.wait(1.0):
            raise StopRequested()
        res = _call(tool_tasks, "GET", "/api/tasks/result", config, query=urllib.parse.urlencode({"id": task_id}))
        if res.get("status") != "running":
            text = f"task {task_id} (files in {task_dir}/)\n" + _format_task(res)
            return cap_tool_output(text, spill_name("run_python_task", task_id), config, ctx["max_output"], ctx["changed"])
    return (f"task {task_id} is still running. Its output is being written to {task_dir}/stdout.txt and "
            f"{task_dir}/stderr.txt; {task_dir}/result.json appears when it finishes.")


def _format_command(res: dict) -> str:
    parts = [f"status: timed out after {res['timeout_s']} s and was killed" if res["timed_out"] else f"exit_code: {res['exit_code']}"]
    for stream in ("stdout", "stderr"):
        out = res[stream]
        if out["file"]:
            parts.append(f"{stream}: saved to \"{out['file']}\" ({out['bytes']} bytes{', truncated' if out['truncated'] else ''})")
        elif out["text"]:
            parts.append(f"--- {stream}{' (truncated)' if out['truncated'] else ''} ---\n{out['text']}")
    return "\n".join(parts)


def _user_command(name: str, args: dict, ctx: dict) -> str:
    """Runs a user-defined command tool (tools/commands.py)."""
    try:
        res = tool_commands.run(ctx["config"], name, args, stop=ctx["stop"], max_output=ctx["max_output"])
    except (ValueError, OSError) as exc:
        raise ToolError(str(exc)) from exc
    if res["stopped"]:
        raise StopRequested()
    ctx["changed"] += res["files"]
    # Flags that are set appear by name, so calls that differ only in a flag get different files.
    key = [arg if value is True else value for arg, value in res["values"].items() if value]
    return cap_tool_output(_format_command(res), spill_name(name, *key), ctx["config"], res["max_output"], ctx["changed"])


def _trace_control(args, ctx):
    name = args.get("name")
    if name is None:
        res = _call(tool_trace, "GET", "/api/trace", ctx["config"])
    else:
        res = _call(tool_trace, "POST", "/api/trace", ctx["config"], body={"name": name, "enabled": args.get("enabled")})
    return "\n".join(f"{t['name']}: {'on' if t['enabled'] else 'off'} - {t['description']}" for t in res["tracepoints"])


# -----------------------------------------------------------------------------
# Memory
# -----------------------------------------------------------------------------
BLOCKED_MEMORY = {
    "key_locked": "the user locked this key",
    "session_frozen": "the user froze memory for this chat",
    "global_frozen": "the user froze memory",
}


def _memory_key(args: dict) -> str | None:
    key = args.get("key")
    if key is None or key == "":
        return None
    return key if isinstance(key, str) else str(key)


def _memory_blocked(event: dict) -> str:
    return (f"Error: memory[\"{event['key']}\"] was not changed: {BLOCKED_MEMORY.get(event['reason'], event['reason'])}. "
            "Do not retry.")


def _get_memory(args, ctx):
    mem = tool_memory.values(ctx["config"])
    key = _memory_key(args)
    if key is not None:
        return json.dumps({key: mem[key]}, ensure_ascii=False) if key in mem else f"Key \"{key}\" not found."
    return json.dumps(mem, ensure_ascii=False, indent=2)


def _save_memory(args, ctx):
    key = _memory_key(args)
    if key is None:
        return "Error: `key` is required."
    value = args.get("value")
    if not isinstance(value, str):
        value = "" if value is None else json.dumps(value, ensure_ascii=False)
    try:
        event = tool_memory.set_value(ctx["config"], key, value, actor="model",
                                      session_id=ctx["session_id"], tool_call_id=ctx["tool_call_id"])
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    return _memory_blocked(event) if event["blocked"] else f"Saved memory[\"{key}\"]."


def _delete_memory(args, ctx):
    key = _memory_key(args)
    if key is None:
        return "Error: `key` is required."
    try:
        event = tool_memory.delete_key(ctx["config"], key, actor="model",
                                       session_id=ctx["session_id"], tool_call_id=ctx["tool_call_id"])
    except FileNotFoundError:
        return f"Key \"{key}\" not found."
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    return _memory_blocked(event) if event["blocked"] else f"Deleted memory[\"{key}\"]."


HANDLERS = {
    "list_user_files": _list_user_files,
    "read_user_file": _read_user_file,
    "write_user_file": _write_user_file,
    "patch_user_file": _patch_user_file,
    "sed_user_file": _sed_user_file,
    "append_user_file": _append_user_file,
    "rename_user_file": _rename_user_file,
    "delete_user_file": _delete_user_file,
    "make_user_dir": _make_user_dir,
    "remove_user_dir": _remove_user_dir,    "backup_user_file": _backup_user_file,
    "web_search": _web_search,
    "web_fetch": _web_fetch,
    "sysjournal_read": _sysjournal_read,
    "gdb_analyze": _gdb_analyze,
    "trace_control": _trace_control,
    "run_python_task": _run_python_task,
    "get_memory": _get_memory,
    "save_memory": _save_memory,
    "delete_memory": _delete_memory,
}


def run(name: str, args: dict, *, config: dict, stop: threading.Event, max_output: int, changed: list,
        session_id: str | None = None, tool_call_id: str | None = None) -> str:
    """Runs a server-native tool; a name outside HANDLERS is run as a user-defined command.
    Workspace files it touched are appended to `changed`.
    `session_id` and `tool_call_id` identify the calling chat and call in the memory audit log.
    Raises ToolError on failure."""
    ctx = {"config": config, "stop": stop, "max_output": max_output, "changed": changed,
           "session_id": session_id, "tool_call_id": tool_call_id}
    handler = HANDLERS.get(name)
    return str(handler(args, ctx) if handler else _user_command(name, args, ctx))
