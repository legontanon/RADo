"""
chats.py — Server-side chats: the agent loop runs here, so a browser reload does not interrupt it.

The server owns chat sessions (tools/chat_store.py) and runs the model/tool loop in a background
thread per chat. Browsers attach to one Server-Sent Events stream (/api/chats/events) that carries
every chat's events, and render from it.

Scheduled runs (tools/scheduler.py) use the same engine through run_to_completion().

Tools:
  - The schemas of the server-side tools live in tools/chat_tool_schemas.json and are added to every run;
    the browser only supplies the schemas of its own browser-only tools.
  - API-backed tools (files, web, journal, tasks, memory) and the chat-delegation tools run on the server.
  - With --with-commands, each enabled user-defined command (tools/commands.py) is a server-side tool too.
  - Browser-only tools (sandbox, stage window, ...) are forwarded to the attached browser
    as `tool_request` events. With no browser attached they fail immediately with an "unavailable"
    result; if the browser disconnects mid-call they resolve as "interrupted". Either way the loop
    keeps going and the model is told, so an interrupted tool is reported rather than silently repeated.

Endpoints:
  GET  /api/chats                 snapshot: all sessions, running ids, partial streams, notices, event seq
  GET  /api/chats/get?id=         one session plus its run state
  GET  /api/chats/events?client=&after=   SSE stream (event ids are sequence numbers)
  POST /api/chats/send            {session, text, model, sampling, max_turns, max_tokens, max_tool_output, system_prompt, tools}
  POST /api/chats/stop            {session}
  POST /api/chats/save            {session}  (a running chat accepts only title changes)
  POST /api/chats/delete          {id}
  POST /api/chats/import          {sessions}  (adds sessions the server does not have yet)
  POST /api/chats/tool-result     {call_id, client, result}
"""

import collections
import http.client
import itertools
import json
import logging
import re
import secrets
import select
import socket
import threading
import time
import urllib.parse
from pathlib import Path

from tools import context_budget
from tools import chat_tools
from tools import commands as tool_commands
from tools import trace as tool_trace
from tools.chat_store import ChatStore, derive_title, normalize_session, repair_dangling_tool_calls, valid_id
from tools.chat_text import LoopGuard, ThinkParser, call_signature, stub_old_tool_results
from tools.chat_tools import StopRequested, ToolError

_fallback_log = logging.getLogger("rado.chats")

SCHEMAS_FILE = Path(__file__).with_name("chat_tool_schemas.json")
TASKS_TOOL = "run_python_task"
SCHEDULED_SYSTEM_PROMPT = (
    "You are RADo running a scheduled job unattended. Nobody can answer questions while you work, so do not ask any. "
    "Complete the task with the tools you have and finish with the final result written in Markdown."
)
MAX_DELEGATION_DEPTH = 3
EVENT_RING = 6000
KEEPALIVE_S = 15
LLAMA_TIMEOUT_S = 600
MAX_TURNS_LIMIT = 200
SAMPLER_FIELDS = ("temperature", "presence_penalty", "repeat_penalty", "dry_allowed_length")
RECOVERY_RE = re.compile(r"500|parse|context|token|quote|json", re.I)
CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

INTERRUPTED_BROWSER_TOOL = (
    "Interrupted: the browser disconnected while this tool was running, so it may or may not have completed. "
    "Check the current state before repeating it."
)
STOPPED_TOOL = "Stopped by the user before this tool finished; it may or may not have completed."


def _unavailable(name: str) -> str:
    return (f"Error: `{name}` needs the browser UI and none is attached right now, so it was not run. "
            "Continue with other tools or answer without it.")


class StopToken(threading.Event):
    """Stop flag shared by a run and the chats it delegates to; setting it also shuts down live model sockets."""

    def __init__(self):
        super().__init__()
        self._socks: set = set()
        self._guard = threading.Lock()

    def register(self, sock) -> None:
        with self._guard:
            self._socks.add(sock)
        if self.is_set():
            self._close(sock)

    def unregister(self, sock) -> None:
        with self._guard:
            self._socks.discard(sock)

    @staticmethod
    def _close(sock) -> None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def set(self) -> None:
        super().set()
        with self._guard:
            socks = list(self._socks)
        for sock in socks:
            self._close(sock)


class Run:
    def __init__(self, sid: str, stop: StopToken):
        self.sid = sid
        self.stop = stop
        self.partial = {"content": "", "reasoning": ""}


class PendingTool:
    def __init__(self, client: str, sid: str):
        self.client = client
        self.sid = sid
        self.done = threading.Event()
        self.result = ""


class Hub:
    """Event bus, run registry and pending browser-tool calls, guarded by one reentrant lock."""

    def __init__(self):
        self.cond = threading.Condition()
        self.events: collections.deque = collections.deque(maxlen=EVENT_RING)
        self.seq = 0
        self.listeners: dict[str, int] = {}
        self._attach_order = itertools.count(1)
        self.pending: dict[str, PendingTool] = {}
        self.runs: dict[str, Run] = {}
        self.notices: dict[str, dict] = {}

    def publish(self, type_: str, **data) -> dict:
        with self.cond:
            self.seq += 1
            ev = {"seq": self.seq, "type": type_, **data}
            self.events.append(ev)
            self.cond.notify_all()
            return ev

    def attach(self, client: str) -> int:
        with self.cond:
            token = self.listeners[client] = next(self._attach_order)
            return token

    def detach(self, client: str, token: int) -> None:
        with self.cond:
            if self.listeners.get(client) != token:
                return  # a newer stream from the same page replaced this one
            self.listeners.pop(client, None)
            for call_id, pend in list(self.pending.items()):
                if pend.client == client and not pend.done.is_set():
                    pend.result = INTERRUPTED_BROWSER_TOOL
                    pend.done.set()
                    self.pending.pop(call_id, None)
                    self.publish("tool_cancel", call_id=call_id, client=client)

    def executor(self) -> str | None:
        with self.cond:
            return max(self.listeners, key=self.listeners.get) if self.listeners else None


hub = Hub()
store: ChatStore | None = None
_config: dict = {}


def start(config: dict) -> None:
    global store, _config
    _config = config
    chats_dir = config.get("chats_dir") or (config["workspace"].parent / "chats")
    store = ChatStore(Path(chats_dir))


def _log(level: int, msg: str) -> None:
    """Logs through the server's logger (syslog or stderr) when available."""
    emit = _config.get("log")
    if emit:
        emit(level, msg)
    else:
        _fallback_log.log(level, msg)


def describe() -> str:
    return f"{len(store.list_snapshots())} chat(s) in {store.dir}" if store else "not started"


# -----------------------------------------------------------------------------
# Session helpers
# -----------------------------------------------------------------------------
def native_tool_schemas(config: dict) -> list[dict]:
    """Schemas of server tools, excluding tools disabled in the server configuration."""
    schemas = json.loads(SCHEMAS_FILE.read_text(encoding="utf-8"))
    flags = {TASKS_TOOL: "with_tasks", "gdb_analyze": "with_gdb"}
    return [t for t in schemas if t["function"]["name"] not in flags or config.get(flags[t["function"]["name"]])]


def _now_ms() -> int:
    return int(time.time() * 1000)


def _new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"


def _meta(sess: dict) -> dict:
    return {"id": sess["id"], "updatedAt": sess["updatedAt"]}


def _budget_on() -> bool:
    """True when llama-server reports a context size, which is what the token budget is measured against."""
    return context_budget.context_size(_config) is not None


def _append_message(sid: str, msg: dict) -> None:
    if _budget_on():
        # Counted here, before the hub lock: /tokenize is an HTTP call and messages do not change afterwards.
        count = context_budget.count_tokens(context_budget.message_text(msg), _config)
        if count is not None:
            msg["_tokens"] = count
    with hub.cond:
        sess = store.get(sid)
        if sess is None:
            raise StopRequested()  # the chat was deleted while it was running
        sess["messages"].append(msg)
        sess["updatedAt"] = _now_ms()
        if msg.get("role") == "user" and len(sess["messages"]) == 1 and not sess.get("customTitle"):
            sess["title"] = derive_title(msg.get("content"))
        store.put(sess)
        hub.publish("message", session=sid, index=len(sess["messages"]) - 1, message=msg,
                    updatedAt=sess["updatedAt"], title=sess["title"])


def _cache_token_counts(sid: str) -> None:
    """Stores `_tokens` on messages that lack it (chats older than the budget, edited or imported messages).
    The /tokenize calls run outside the hub lock."""
    with hub.cond:
        sess = store.get(sid)
        todo = [(m, context_budget.message_text(m)) for m in sess["messages"]
                if context_budget.cached_tokens(m) is None] if sess else []
    counted = []
    for msg, text in todo:
        count = context_budget.count_tokens(text, _config)
        if count is None:
            break  # /tokenize is unavailable; the budget estimates until it answers again
        counted.append((msg, count))
    if not counted:
        return
    with hub.cond:
        sess = store.get(sid)
        if sess is None:
            return
        live = {id(m) for m in sess["messages"]}
        for msg, count in counted:
            if id(msg) in live:
                msg["_tokens"] = count
        store.put(sess)


def _reconcile_token_counts(messages: list, previous: list) -> None:
    """A page can edit or compact messages, so a `_tokens` it sends is kept only for text the server counted itself."""
    known = {context_budget.message_text(m): m["_tokens"] for m in previous if context_budget.cached_tokens(m) is not None}
    for msg in messages:
        count = known.get(context_budget.message_text(msg))
        if count is None:
            msg.pop("_tokens", None)
        else:
            msg["_tokens"] = count


def _notice(sid: str, text: str, is_error: bool = False, show_recovery: bool = False) -> None:
    notice = {"text": text, "isError": is_error, "showRecovery": show_recovery}
    with hub.cond:
        hub.notices[sid] = notice
        hub.publish("notice", session=sid, **notice)


def _begin_run(sid: str, stop: StopToken) -> Run:
    with hub.cond:
        if sid in hub.runs:
            raise ValueError("Chat is already running.")
        sess = store.get(sid)
        if sess is None:
            raise FileNotFoundError(f"Chat '{sid}' not found.")
        if repair_dangling_tool_calls(sess):
            store.put(sess)
        run = Run(sid, stop)
        hub.runs[sid] = run
        hub.notices.pop(sid, None)
        hub.publish("run_started", session=sid)
        return run


def _end_run(sid: str) -> None:
    with hub.cond:
        hub.runs.pop(sid, None)
        hub.publish("run_finished", session=sid)


# -----------------------------------------------------------------------------
# Model streaming
# -----------------------------------------------------------------------------
def log_tool_definitions(tools, emit) -> None:
    """Logs each tool name, description and parameter description (--trace-tools)."""
    if not isinstance(tools, list):
        emit("[trace-tools] payload has no tools")
        return
    emit(f"[trace-tools] {len(tools)} tool(s) sent to llama-server")
    for tool in tools:
        fn = tool.get("function", {}) if isinstance(tool, dict) else {}
        params = fn.get("parameters", {}).get("properties", {}) if isinstance(fn.get("parameters"), dict) else {}
        emit(f"[trace-tools] {fn.get('name')}: {fn.get('description')!r}")
        for pname, pschema in params.items():
            desc = pschema.get("description") if isinstance(pschema, dict) else None
            emit(f"[trace-tools]   .{pname}: {desc!r}")


def _stream_completion(messages: list, cfg: dict, run: Run) -> dict:
    body = {"model": cfg["model"], "messages": messages, "stream": True,
            "stream_options": {"include_usage": True}, **cfg["sampling"]}
    if cfg.get("reasoning_effort"):
        body["reasoning_effort"] = cfg["reasoning_effort"]
    if cfg.get("max_tokens"):
        body["max_tokens"] = cfg["max_tokens"]
    if cfg["tools"]:
        body["tools"] = cfg["tools"]
        body["tool_choice"] = "auto"
    if tool_trace.is_on(_config, "tools"):
        log_tool_definitions(body.get("tools"), lambda m: _log(logging.INFO, m))

    upstream = urllib.parse.urlparse(_config["llama_url"])
    conn_cls = http.client.HTTPSConnection if upstream.scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(upstream.hostname, upstream.port or (443 if upstream.scheme == "https" else 80), timeout=LLAMA_TIMEOUT_S)
    content, reasoning = [], []

    def add_content(text: str) -> None:
        content.append(text)
        with hub.cond:
            run.partial["content"] += text
            hub.publish("delta", session=run.sid, content=text)

    def add_reasoning(text: str) -> None:
        reasoning.append(text)
        with hub.cond:
            run.partial["reasoning"] += text
            hub.publish("delta", session=run.sid, reasoning=text)

    think = ThinkParser(add_content, add_reasoning)
    tool_calls: dict[int, dict] = {}
    finish_reason, usage = None, None
    sock = None
    try:
        try:
            # An explicit connect keeps a handle on the socket; http.client drops it from the connection
            # object once a "Connection: close" response starts, but a stop must still be able to cut the stream.
            conn.connect()
            sock = conn.sock
            run.stop.register(sock)
            headers = {"Content-Type": "application/json"}
            if _config.get("api_key"):
                headers["Authorization"] = f"Bearer {_config['api_key']}"
            conn.request("POST", "/v1/chat/completions", body=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                         headers=headers)
            resp = conn.getresponse()
            if resp.status != 200:
                raise RuntimeError(f"HTTP {resp.status} {resp.reason}: {resp.read(4000).decode('utf-8', 'replace')}")
            while True:
                raw = resp.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                payload = line[5:].strip()
                if payload == "[DONE]":
                    continue
                try:
                    chunk = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                if isinstance(chunk.get("usage"), dict) and isinstance(chunk["usage"].get("total_tokens"), int):
                    usage = chunk["usage"]
                elif isinstance(chunk.get("timings"), dict) and isinstance(chunk["timings"].get("prompt_n"), int):
                    t = chunk["timings"]
                    usage = {"prompt_tokens": t["prompt_n"], "completion_tokens": t.get("predicted_n") or 0,
                             "total_tokens": t["prompt_n"] + (t.get("predicted_n") or 0)}
                choices = chunk.get("choices") or []
                if not choices:
                    continue
                if choices[0].get("finish_reason"):
                    finish_reason = choices[0]["finish_reason"]
                delta = choices[0].get("delta") or {}
                if isinstance(delta.get("reasoning_content"), str) and delta["reasoning_content"]:
                    add_reasoning(delta["reasoning_content"])
                if isinstance(delta.get("content"), str) and delta["content"]:
                    think.push(delta["content"])
                for tc in delta.get("tool_calls") or []:
                    entry = tool_calls.setdefault(tc.get("index") or 0, {
                        "id": tc.get("id") or _new_id("call"), "type": "function", "function": {"name": "", "arguments": ""}})
                    if tc.get("id"):
                        entry["id"] = tc["id"]
                    fn = tc.get("function") or {}
                    entry["function"]["name"] += fn.get("name") or ""
                    entry["function"]["arguments"] += fn.get("arguments") or ""
        except (OSError, http.client.HTTPException, ValueError) as exc:
            if run.stop.is_set():
                raise StopRequested() from exc
            raise RuntimeError(f"Failed reaching llama-server ({_config['llama_url']}): {exc}") from exc
    finally:
        if sock is not None:
            run.stop.unregister(sock)
        conn.close()
    if run.stop.is_set():
        raise StopRequested()
    think.flush()
    calls = [tool_calls[k] for k in sorted(tool_calls)]
    if tool_trace.is_on(_config, "tool-args"):
        for c in calls:
            raw = c["function"]["arguments"]
            _log(logging.INFO, f"[trace-tool-args] {c['function']['name']} ({len(raw)} chars raw): "
                               f"{raw if len(raw) <= 4000 else raw[:2000] + ' ... ' + raw[-1900:]!r}")
    if not "".join(content) and not calls:
        _log(logging.WARNING, "Empty completion (no content, no tool calls): likely immediate EOS or tool-call parse miss "
                              f"(check llama-server --jinja); finish_reason={finish_reason}")
    return {"content": "".join(content), "reasoning": "".join(reasoning), "tool_calls": calls,
            "finish_reason": finish_reason, "usage": usage}


def _api_messages(sess: dict, cfg: dict) -> list:
    """The chat as model messages. Each keeps its cached `_tokens` for _within_budget(), which removes it."""
    sys_text = cfg["system_prompt"]
    if sess.get("systemPrompt"):
        sys_text = f"{sys_text}\n\nDELEGATED WORKER INSTRUCTIONS:\n{sess['systemPrompt']}"
    msgs = [{"role": "system", "content": sys_text}] if sys_text else []
    for m in sess["messages"]:
        role = m.get("role")
        if role == "user":
            entry = {"role": "user", "content": m.get("content")}
        elif role == "assistant":
            entry = {"role": "assistant", "content": m.get("content") or ""}
            if isinstance(m.get("tool_calls"), list) and m["tool_calls"]:
                entry["tool_calls"] = m["tool_calls"]
        elif role == "tool":
            entry = {"role": "tool", "tool_call_id": m.get("tool_call_id"), "content": m.get("content") or "",
                     "_toolName": m.get("_toolName")}
        else:
            continue
        if "_tokens" in m:
            entry["_tokens"] = m["_tokens"]
        msgs.append(entry)
    return [{k: v for k, v in m.items() if k != "_toolName"} for m in stub_old_tool_results(msgs)]


def _within_budget(messages: list, cfg: dict) -> list:
    """Prunes to the token budget, then drops the cached counts so they are never sent upstream.
    Call it without the hub lock: it can reach llama-server's /props and /tokenize."""
    messages = context_budget.fit_messages(messages, _config, cfg["tools"], cfg.get("max_tokens") or 0)
    return [{k: v for k, v in m.items() if k != "_tokens"} for m in messages]


# -----------------------------------------------------------------------------
# Tools
# -----------------------------------------------------------------------------
CHAT_TOOLS = {"create_chat", "send_to_chat", "list_chats", "read_chat"}


def _clamp_turns(value, default: int = 6) -> int:
    try:
        return max(1, min(12, int(value) or default))
    except (TypeError, ValueError):
        return default


def _chat_tool(name: str, args: dict, ctx: dict) -> str:
    sid, depth = ctx["sid"], ctx["depth"]
    if name in ("create_chat", "send_to_chat") and depth >= MAX_DELEGATION_DEPTH:
        return f"Error: Maximum delegation depth ({MAX_DELEGATION_DEPTH}) reached."

    if name == "create_chat":
        title = args.get("title") if isinstance(args.get("title"), str) else ""
        now = _now_ms()
        worker = normalize_session({
            "id": _new_id("sess"), "title": title or "Delegated Task", "customTitle": bool(title), "parentId": sid,
            "systemPrompt": args["system_prompt"].strip() if isinstance(args.get("system_prompt"), str) else "",
            "createdAt": now, "updatedAt": now, "messages": [],
        })
        with hub.cond:
            store.put(worker)
            hub.publish("session", session=worker["id"], updatedAt=worker["updatedAt"])
        first = args.get("initial_message")
        if isinstance(first, str) and first.strip():
            reply = _delegate(worker["id"], first.strip(), ctx, _clamp_turns(args.get("max_turns")))
            return json.dumps({"session_id": worker["id"], "title": store.snapshot(worker["id"])["title"], "reply": reply})
        return json.dumps({"session_id": worker["id"], "title": worker["title"], "status": "created"})

    if name == "send_to_chat":
        target_id = str(args.get("session_id") or "").strip()
        if not target_id:
            return "Error: `session_id` is required."
        if target_id == sid:
            return "Error: A chat cannot send a delegated message to itself."
        if store.snapshot(target_id) is None:
            return f"Error: Session \"{target_id}\" not found."
        reply = _delegate(target_id, str(args.get("message") or ""), ctx, _clamp_turns(args.get("max_turns")))
        return json.dumps({"session_id": target_id, "title": store.snapshot(target_id)["title"], "reply": reply})

    if name == "list_chats":
        with hub.cond:
            return json.dumps([{"id": s["id"], "title": s["title"], "parentId": s.get("parentId"),
                                "messages": len(s["messages"]), "running": s["id"] in hub.runs}
                               for s in store.list_snapshots()], indent=2)

    target = store.snapshot(str(args.get("session_id") or "").strip())
    if target is None:
        return f"Error: Session \"{args.get('session_id')}\" not found."
    try:
        tail = max(1, min(50, int(args.get("tail_messages") or 12)))
    except (TypeError, ValueError):
        tail = 12
    msgs = [{"role": m.get("role"),
             "content": m["content"][:1500] + "… [truncated]" if isinstance(m.get("content"), str) and len(m["content"]) > 1500 else m.get("content"),
             "tool_calls": [(t.get("function") or {}).get("name") for t in m["tool_calls"]] if m.get("tool_calls") else None}
            for m in target["messages"][-tail:]]
    return json.dumps({"session_id": target["id"], "title": target["title"], "messages": msgs}, indent=2)


def _delegate(sid: str, text: str, ctx: dict, max_turns: int) -> str:
    run = _begin_run(sid, ctx["stop"])
    try:
        return _run_turns(run, text, depth=ctx["depth"] + 1, max_turns=max_turns, cfg=ctx["cfg"])
    finally:
        _end_run(sid)


def _forward_to_browser(name: str, raw_args: str, call_id: str, ctx: dict) -> str:
    key = f"{ctx['sid']}:{call_id}"
    with hub.cond:
        client = hub.executor()
        if client is None:
            return _unavailable(name)
        pend = PendingTool(client, ctx["sid"])
        hub.pending[key] = pend
        hub.publish("tool_request", session=ctx["sid"], call_id=key, executor=client, name=name,
                    arguments=raw_args, depth=ctx["depth"])
    while not pend.done.wait(0.5):
        if ctx["stop"].is_set():
            with hub.cond:
                hub.pending.pop(key, None)
                hub.publish("tool_cancel", call_id=key, client=client)
            raise StopRequested()
    return pend.result


def _execute_tool(tc: dict, ctx: dict) -> str:
    cfg = ctx["cfg"]
    fn = tc.get("function") or {}
    name = fn.get("name") or ""
    if name not in cfg["tool_names"]:
        return f"Error: Unknown tool \"{name}\"."
    raw_args = fn.get("arguments") or ""
    try:
        args = json.loads(raw_args) if raw_args else {}
    except json.JSONDecodeError as exc:
        return f"Error: Invalid JSON arguments for {name}: {exc}"
    if not isinstance(args, dict):
        return f"Error: Arguments for {name} must be a JSON object."
    try:
        if name in CHAT_TOOLS:
            return _chat_tool(name, args, ctx)
        if name in chat_tools.HANDLERS or name in cfg.get("command_names", ()):
            changed: list = []
            try:
                return chat_tools.run(name, args, config=_config, stop=ctx["stop"], max_output=cfg["max_output"], changed=changed,
                                      session_id=ctx["sid"], tool_call_id=tc.get("id"))
            finally:
                if changed:
                    hub.publish("files_changed", session=ctx["sid"], names=sorted(set(changed)))
        return _forward_to_browser(name, raw_args, tc.get("id") or _new_id("call"), ctx)
    except StopRequested:
        raise
    except ToolError as exc:
        return f"Error executing {name}: {exc}"
    except Exception as exc:
        _log(logging.ERROR, f"tool {name} failed: {exc}")
        return f"Error executing {name}: {exc}"


# -----------------------------------------------------------------------------
# Agent loop
# -----------------------------------------------------------------------------
def _run_turns(run: Run, user_text: str, *, depth: int, max_turns: int, cfg: dict) -> str:
    sid, stop = run.sid, run.stop
    _append_message(sid, {"role": "user", "content": user_text})
    guard = LoopGuard()
    final_reply = ""
    ctx = {"sid": sid, "depth": depth, "stop": stop, "cfg": cfg}
    for turn in range(max_turns):
        if stop.is_set():
            raise StopRequested()
        if _budget_on():
            _cache_token_counts(sid)
        with hub.cond:
            sess = store.get(sid)
            if sess is None:
                raise StopRequested()
            api_messages = _api_messages(sess, cfg)
            run.partial = {"content": "", "reasoning": ""}
            hub.publish("turn_start", session=sid)
        # A run that must end in text gets no tools on its last turn, so the model has to answer.
        turn_cfg = {**cfg, "tools": []} if cfg.get("final_turn_text") and turn == max_turns - 1 else cfg
        api_messages = _within_budget(api_messages, turn_cfg)
        try:
            res = _stream_completion(api_messages, turn_cfg, run)
        finally:
            with hub.cond:
                run.partial = {"content": "", "reasoning": ""}
        if res["usage"] and res["usage"].get("total_tokens"):
            hub.publish("usage", session=sid, total_tokens=res["usage"]["total_tokens"])

        assistant = {"role": "assistant", "content": res["content"], "_reasoning": res["reasoning"]}
        if res["tool_calls"]:
            assistant["tool_calls"] = res["tool_calls"]
        _append_message(sid, assistant)

        if not res["tool_calls"]:
            final_reply = res["content"]
            _log(logging.INFO, f"Agent loop for {sid} ended on turn {turn + 1}/{max_turns}: no tool calls")
            break

        answered: set = set()
        try:
            for tc in res["tool_calls"]:
                if stop.is_set():
                    raise StopRequested()
                name = (tc.get("function") or {}).get("name") or ""
                sig = call_signature(name, (tc.get("function") or {}).get("arguments"))
                result = guard.check(sig)
                if result is None:
                    result = _execute_tool(tc, ctx)
                    result += guard.record(sig, result)
                else:
                    _log(logging.WARNING, f"Blocked repeated tool call {name}")
                if stop.is_set():
                    raise StopRequested()
                _append_message(sid, {"role": "tool", "tool_call_id": tc.get("id"), "_toolName": name or "tool", "content": result})
                answered.add(tc.get("id"))
        except StopRequested:
            for tc in res["tool_calls"]:
                if tc.get("id") not in answered:
                    try:
                        _append_message(sid, {"role": "tool", "tool_call_id": tc.get("id"),
                                              "_toolName": (tc.get("function") or {}).get("name") or "tool", "content": STOPPED_TOOL})
                    except StopRequested:
                        break
            raise
        if guard.tripped:
            _notice(sid, "Stopped: the model kept repeating the same tool calls. Send a message to continue, ideally with a hint.", True)
            break
        if turn == max_turns - 1:
            _log(logging.WARNING, f"Agent loop hit maxTurns ({max_turns}) while still calling tools")
            _notice(sid, f"Stopped after {max_turns} turns (turn limit). Send a message to continue.", True)
    return final_reply


def _thread_main(run: Run, text: str, max_turns: int, cfg: dict) -> None:
    sid = run.sid
    try:
        _run_turns(run, text, depth=0, max_turns=max_turns, cfg=cfg)
    except StopRequested:
        _notice(sid, "Generation aborted.")
    except Exception as exc:
        _log(logging.WARNING, f"Chat {sid} failed: {exc}")
        _notice(sid, f"Request failed: {exc}", True, bool(RECOVERY_RE.search(str(exc))))
    finally:
        _end_run(sid)


def scheduled_cfg(use_tools: bool, model: str = "local-rado") -> dict:
    """Run settings for an unattended scheduled job: no browser, so only server-side tools (or none)."""
    commands = tool_commands.tool_schemas(_config) if use_tools else []
    tools = native_tool_schemas(_config) + commands if use_tools else []
    return {
        "model": model, "sampling": {}, "tools": tools,
        "tool_names": {t["function"]["name"] for t in tools},
        "command_names": {t["function"]["name"] for t in commands},
        "max_output": _config.get("max_tool_output", 16_000),
        "system_prompt": SCHEDULED_SYSTEM_PROMPT,
        "final_turn_text": True,
    }


def run_to_completion(title: str, prompt: str, cfg: dict, max_turns: int, *, schedule: str | None = None) -> dict:
    """Creates a chat, runs `prompt` in it to the end on the calling thread and returns
    {"session": id, "reply": text, "tool_calls": n}. The chat is a normal stored chat, visible in the UI.
    Raises RuntimeError if the run produced no reply."""
    now = _now_ms()
    sess = normalize_session({"id": _new_id("sess"), "title": title, "customTitle": True, "createdAt": now,
                              "updatedAt": now, "messages": [], **({"schedule": schedule} if schedule else {})})
    with hub.cond:
        store.put(sess)
        hub.publish("session", session=sess["id"], updatedAt=sess["updatedAt"])
    run = _begin_run(sess["id"], StopToken())
    try:
        reply = _run_turns(run, prompt, depth=0, max_turns=max_turns, cfg=cfg)
    except StopRequested:
        _notice(sess["id"], "Generation aborted.")
        err = RuntimeError("the chat was stopped or deleted")
        err.chat_id = sess["id"]
        raise err
    except Exception as exc:
        _notice(sess["id"], f"Request failed: {exc}", True)
        exc.chat_id = sess["id"]
        raise
    finally:
        _end_run(sess["id"])
    final = store.snapshot(sess["id"]) or sess
    calls = sum(len(m.get("tool_calls") or []) for m in final["messages"] if m.get("role") == "assistant")
    if not reply.strip():
        notice = hub.notices.get(sess["id"])
        err = RuntimeError(notice["text"] if notice else "the model returned an empty reply")
        err.chat_id = sess["id"]
        raise err
    return {"session": sess["id"], "reply": reply, "tool_calls": calls}


def delete_chat(sid: str) -> bool:
    """Deletes a chat (stopping it if it is running) and tells attached pages."""
    with hub.cond:
        run = hub.runs.get(sid)
        if run:
            run.stop.set()
        existed = store.delete(sid)
        hub.notices.pop(sid, None)
        if existed:
            hub.publish("session_deleted", session=sid)
        return existed


def list_chats_meta() -> list[dict]:
    """Id, createdAt, schedule and running flag of every chat, newest first."""
    with hub.cond:
        return [{"id": s["id"], "createdAt": s.get("createdAt", 0), "schedule": s.get("schedule"), "running": s["id"] in hub.runs}
                for s in store.list_snapshots()]


def start_run(sid: str, text: str, max_turns: int, cfg: dict) -> None:
    run = _begin_run(sid, StopToken())
    threading.Thread(target=_thread_main, args=(run, text, max_turns, cfg), name=f"chat-{sid}", daemon=True).start()


# -----------------------------------------------------------------------------
# HTTP
# -----------------------------------------------------------------------------
def _snapshot(only: str | None = None) -> dict:
    with hub.cond:
        sessions = [store.snapshot(only)] if only else store.list_snapshots()
        ids = {s["id"] for s in sessions if s}
        return {
            "sessions": [s for s in sessions if s],
            "running": [sid for sid in hub.runs if sid in ids],
            "partials": {sid: dict(r.partial) for sid, r in hub.runs.items() if sid in ids},
            "notices": {sid: n for sid, n in hub.notices.items() if sid in ids},
            "seq": hub.seq,
        }


def _merge_tools(native: list[dict], extra: list[dict]) -> list[dict]:
    """Server-side schemas first; a browser-supplied schema never replaces one of them."""
    taken = {t["function"]["name"] for t in native}
    return native + [t for t in extra if (t.get("function") or {}).get("name") not in taken]


def _build_cfg(body: dict) -> dict:
    extra = body.get("tools") or []
    if not isinstance(extra, list) or not all(isinstance(t, dict) for t in extra):
        raise ValueError("`tools` must be a list of tool definitions.")
    commands = tool_commands.tool_schemas(_config)
    tools = _merge_tools(native_tool_schemas(_config) + commands, extra)
    names = {(t.get("function") or {}).get("name") for t in tools}
    sampling = body.get("sampling") or {}
    if not isinstance(sampling, dict):
        raise ValueError("`sampling` must be an object.")
    reasoning_effort = body.get("reasoning_effort")
    if reasoning_effort not in (None, "", "low", "medium", "high"):
        raise ValueError("`reasoning_effort` must be low, medium, or high.")
    clean = {k: sampling[k] for k in SAMPLER_FIELDS
             if isinstance(sampling.get(k), (int, float)) and not isinstance(sampling.get(k), bool)}
    max_output = body.get("max_tool_output")
    if not isinstance(max_output, int) or isinstance(max_output, bool) or max_output < 0:
        max_output = _config.get("max_tool_output", 16_000)
    max_tokens = body.get("max_tokens")
    if not isinstance(max_tokens, int) or isinstance(max_tokens, bool) or max_tokens < 0:
        max_tokens = 0
    model = body.get("model")
    system_prompt = body.get("system_prompt")
    return {
        "model": model if isinstance(model, str) and model else "local-rado",
        "sampling": clean,
        "reasoning_effort": reasoning_effort or None,
        "tools": tools,
        "tool_names": {n for n in names if n},
        "command_names": {t["function"]["name"] for t in commands},
        "max_output": max_output,
        "max_tokens": max_tokens,  # most the model may generate per turn; 0 = no limit
        "system_prompt": system_prompt if isinstance(system_prompt, str) else "",
    }


def _peer_closed(sock) -> bool:
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        return bool(readable) and sock.recv(1, socket.MSG_PEEK) == b""
    except (OSError, ValueError):
        return True


def _serve_events(handler, client: str, after: int) -> None:
    handler.send_response(200)
    handler.send_cors_headers()
    handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Connection", "close")
    handler.end_headers()
    handler.close_connection = True

    def write(ev: dict) -> None:
        handler.wfile.write(f"id: {ev['seq']}\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n".encode("utf-8"))

    token = hub.attach(client)
    last_write = time.monotonic()
    try:
        cursor = after
        with hub.cond:
            first = hub.events[0]["seq"] if hub.events else hub.seq + 1
            gap = after > hub.seq or (after < hub.seq and after + 1 < first)
        if gap:
            write({"seq": after, "type": "resync"})
            handler.wfile.flush()
            return
        while True:
            with hub.cond:
                if not hub.events or hub.events[-1]["seq"] <= cursor:
                    hub.cond.wait(1.0)
                batch = []
                if hub.events and hub.events[-1]["seq"] > cursor:
                    start = cursor + 1 - hub.events[0]["seq"]
                    if start < 0:
                        batch = None  # the ring moved past this reader
                    else:
                        batch = list(itertools.islice(hub.events, start, None))
            if batch is None:
                write({"seq": cursor, "type": "resync"})
                handler.wfile.flush()
                return
            if batch:
                for ev in batch:
                    write(ev)
                cursor = batch[-1]["seq"]
                handler.wfile.flush()
                last_write = time.monotonic()
            elif time.monotonic() - last_write > KEEPALIVE_S:
                handler.wfile.write(b": keep-alive\n\n")
                handler.wfile.flush()
                last_write = time.monotonic()
            if _peer_closed(handler.connection):
                return
    except (BrokenPipeError, ConnectionResetError, OSError):
        return
    finally:
        hub.detach(client, token)


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    if path == "/api/chats":
        handler.send_json(200, _snapshot())
        return True
    if path == "/api/chats/get":
        sid = (urllib.parse.parse_qs(query_str).get("id") or [""])[0]
        snap = _snapshot(sid) if valid_id(sid) else {"sessions": []}
        if not snap["sessions"]:
            handler.send_json(404, {"error": f"Chat '{sid}' not found."})
            return True
        handler.send_json(200, {**snap, "session": snap["sessions"][0]})
        return True
    if path == "/api/chats/events":
        qs = urllib.parse.parse_qs(query_str)
        client = (qs.get("client") or [""])[0]
        if not CLIENT_ID_RE.match(client):
            raise ValueError("`client` must be 1-64 characters of letters, digits, '_' or '-'.")
        try:
            after = int((qs.get("after") or ["0"])[0])
        except ValueError:
            raise ValueError("`after` must be an integer.")
        _serve_events(handler, client, after)
        return True
    return False


def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    if not path.startswith("/api/chats/"):
        return False
    action = path[len("/api/chats/"):]
    body = handler.read_json_body()

    if action == "send":
        sid, text = body.get("session"), body.get("text")
        if not valid_id(sid):
            raise ValueError("`session` is required.")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("`text` must be a non-empty string.")
        max_turns = body.get("max_turns")
        if not isinstance(max_turns, int) or isinstance(max_turns, bool) or max_turns < 1:
            max_turns = 40
        cfg = _build_cfg(body)
        try:
            start_run(sid, text, min(max_turns, MAX_TURNS_LIMIT), cfg)
        except ValueError as exc:
            handler.send_json(409, {"error": str(exc)})
            return True
        handler.send_json(202, {"ok": True})
        return True

    if action == "stop":
        sid = body.get("session")
        with hub.cond:
            run = hub.runs.get(sid) if isinstance(sid, str) else None
        if run:
            run.stop.set()
        handler.send_json(200, {"ok": True, "was_running": run is not None})
        return True

    if action == "save":
        sess = normalize_session(body.get("session"))
        with hub.cond:
            current = store.get(sess["id"])
            if sess["id"] in hub.runs and current is not None:
                current["title"], current["customTitle"] = sess["title"], sess["customTitle"]
                store.put(current)
                handler.send_json(200, {"ok": True, "metadata_only": True})
                return True
            _reconcile_token_counts(sess["messages"], current["messages"] if current else [])
            store.put(sess)
            hub.publish("session", session=sess["id"], updatedAt=sess["updatedAt"])
        handler.send_json(200, {"ok": True})
        return True

    if action == "delete":
        sid = body.get("id")
        if not valid_id(sid):
            raise ValueError("`id` is required.")
        handler.send_json(200, {"ok": True, "deleted": delete_chat(sid)})
        return True

    if action == "import":
        incoming = body.get("sessions")
        if not isinstance(incoming, list):
            raise ValueError("`sessions` must be a list.")
        added = 0
        with hub.cond:
            for raw in incoming:
                sess = normalize_session(raw)
                if store.get(sess["id"]) is None:
                    _reconcile_token_counts(sess["messages"], [])
                    repair_dangling_tool_calls(sess)
                    store.put(sess)
                    hub.publish("session", session=sess["id"], updatedAt=sess["updatedAt"])
                    added += 1
        handler.send_json(200, {"ok": True, "imported": added})
        return True

    if action == "tool-result":
        key, client = body.get("call_id"), body.get("client")
        with hub.cond:
            pend = hub.pending.get(key) if isinstance(key, str) else None
            if pend is None or pend.client != client or pend.done.is_set():
                handler.send_json(200, {"ok": False, "stale": True})
                return True
            pend.result = str(body.get("result") if body.get("result") is not None else "")
            hub.pending.pop(key, None)
            pend.done.set()
        handler.send_json(200, {"ok": True})
        return True

    return False
