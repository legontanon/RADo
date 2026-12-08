"""
Server-side scheduled LLM queries.

Jobs live in workspace/schedules.json and are re-read on every tick, so edits apply without a restart:

    {"schedules": [{"name": "daily-news", "cron": "0 8 * * *", "prompt": "...",
                    "output": "scheduler/out/daily-news.md", "enabled": true, "use_tools": false}]}

- Cron is 5 fields (minute hour day-of-month month day-of-week) in server local time.
- Each run calls llama-server /v1/chat/completions and writes the reply to `output` (jailed).
- Sandbox tool use (run_python_task) is allowed only when the server runs with --with-tasks.
- Each run appends one JSON line to workspace/scheduler/runs.jsonl.
- One worker thread runs jobs FIFO, so runs never overlap.
- Missed slots: if a schedule has a run in the log and a slot was missed while the server was down,
  it runs once on startup, then resumes. A schedule with no log entries yet is not backfilled.
"""

import datetime
import json
import logging
import queue
import re
import threading
import time
import urllib.request
from pathlib import Path

from tools import tasks as tool_tasks
from tools.files import JailError, resolve_jailed_path

SCHEDULES_FILE = "schedules.json"
RUNS_FILE = "scheduler/runs.jsonl"
DEFAULT_OUTPUT_DIR = "scheduler/out"
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
TICK_S = 15
CHAT_TIMEOUT_S = 600
MAX_TOOL_ROUNDS = 5
MAX_PENDING = 100
MAX_SEARCH_MINUTES = 366 * 24 * 60
TOOL_WAIT_MARGIN_S = 30

# (min, max) for minute, hour, day-of-month, month, day-of-week (7 is folded to Sunday = 0)
FIELD_RANGES = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)]

RUN_PYTHON_TASK_SCHEMA = {
    "type": "function",
    "function": {
        "name": "run_python_task",
        "description": "Runs a Python 3 script in the server-side sandbox and returns its stdout, stderr and exit code.",
        "parameters": {
            "type": "object",
            "properties": {
                "code": {"type": "string", "description": "Complete Python source to execute. Print results to stdout."},
                "timeout_s": {"type": "integer", "description": "Max run time in seconds, 1-120 (default 30)."},
            },
            "required": ["code"],
        },
    },
}

log = logging.getLogger("rado.scheduler")

_queue: "queue.Queue[dict]" = queue.Queue(maxsize=MAX_PENDING)
_config: dict = {}
_started = False
_start_lock = threading.Lock()
_last_load_error: list = [None]


# -----------------------------------------------------------------------------
# Cron
# -----------------------------------------------------------------------------
def _parse_field(text: str, lo: int, hi: int) -> set[int]:
    values: set[int] = set()
    for part in text.split(","):
        base, _, step_s = part.partition("/")
        step = int(step_s) if step_s else 1
        if step < 1:
            raise ValueError(f"invalid step in '{text}'")
        if base == "*":
            start, end = lo, hi
        elif "-" in base:
            a, _, b = base.partition("-")
            start, end = int(a), int(b)
        else:
            start = int(base)
            end = hi if step_s else start  # "5/15" means 5, 20, 35, 50
        if not lo <= start <= end <= hi:
            raise ValueError(f"value out of range in '{text}'")
        values.update(range(start, end + 1, step))
    return values


class Cron:
    def __init__(self, expr: str):
        fields = (expr or "").split()
        if len(fields) != 5:
            raise ValueError("cron must have 5 fields: minute hour day month weekday")
        parsed = [_parse_field(f, lo, hi) for f, (lo, hi) in zip(fields, FIELD_RANGES)]
        self.minute, self.hour, self.dom, self.month = parsed[0], parsed[1], parsed[2], parsed[3]
        self.dow = {d % 7 for d in parsed[4]}
        # Vixie cron rule: when both day fields are restricted, a day matches if either does.
        self.dom_star = fields[2].startswith("*")
        self.dow_star = fields[4].startswith("*")

    def matches(self, t: datetime.datetime) -> bool:
        if t.minute not in self.minute or t.hour not in self.hour or t.month not in self.month:
            return False
        dom_ok = t.day in self.dom
        dow_ok = (t.isoweekday() % 7) in self.dow
        if self.dom_star and self.dow_star:
            return True
        if self.dom_star:
            return dow_ok
        if self.dow_star:
            return dom_ok
        return dom_ok or dow_ok

    def next_after(self, t: datetime.datetime) -> datetime.datetime | None:
        """First matching minute strictly after `t`."""
        cur = t.replace(second=0, microsecond=0) + datetime.timedelta(minutes=1)
        for _ in range(MAX_SEARCH_MINUTES):
            if self.matches(cur):
                return cur
            cur += datetime.timedelta(minutes=1)
        return None

    def latest_at_or_before(self, t: datetime.datetime) -> datetime.datetime | None:
        cur = t.replace(second=0, microsecond=0)
        for _ in range(MAX_SEARCH_MINUTES):
            if self.matches(cur):
                return cur
            cur -= datetime.timedelta(minutes=1)
        return None


# -----------------------------------------------------------------------------
# schedules.json and run log
# -----------------------------------------------------------------------------
def _normalize(raw, seen: set[str], ws: Path) -> dict:
    entry = {"name": None, "cron": None, "prompt": None, "output": None,
             "enabled": True, "use_tools": False, "error": None, "compiled": None}
    if not isinstance(raw, dict):
        entry["error"] = "schedule entry must be an object"
        return entry
    name = raw.get("name")
    entry["name"] = name if isinstance(name, str) else None
    try:
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise ValueError("name must be 1-64 chars: letters, digits, '-' or '_'")
        if name in seen:
            raise ValueError(f"duplicate schedule name '{name}'")
        seen.add(name)
        entry["cron"] = raw.get("cron")
        entry["compiled"] = Cron(raw.get("cron"))
        prompt = raw.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("prompt must be a non-empty string")
        entry["prompt"] = prompt
        output = raw.get("output", f"{DEFAULT_OUTPUT_DIR}/{name}.md")
        if not isinstance(output, str) or not output.strip():
            raise ValueError("output must be a non-empty string")
        resolve_jailed_path(ws, output)
        entry["output"] = output
        entry["enabled"] = bool(raw.get("enabled", True))
        entry["use_tools"] = bool(raw.get("use_tools", False))
    except ValueError as exc:
        entry["error"] = str(exc)
        entry["compiled"] = None
    return entry


def read_schedules(ws: Path) -> list[dict]:
    path = resolve_jailed_path(ws, SCHEDULES_FILE)
    if not path.is_file():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    items = data.get("schedules") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise ValueError(f"{SCHEDULES_FILE} must contain a 'schedules' list.")
    seen: set[str] = set()
    return [_normalize(raw, seen, ws) for raw in items]


def _read_runs(ws: Path) -> list[dict]:
    path = resolve_jailed_path(ws, RUNS_FILE)
    if not path.is_file():
        return []
    runs = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            runs.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return runs


def _append_run(ws: Path, record: dict) -> None:
    path = resolve_jailed_path(ws, RUNS_FILE)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")


def _iso(t: datetime.datetime | None) -> str | None:
    return t.isoformat(timespec="minutes") if t else None


def _last_cron_slot(runs: list[dict], name: str) -> str | None:
    slots = [r.get("scheduled_for") for r in runs
             if r.get("schedule") == name and r.get("trigger") != "manual" and r.get("scheduled_for")]
    return max(slots) if slots else None


# -----------------------------------------------------------------------------
# LLM call with optional sandbox tool use
# -----------------------------------------------------------------------------
def _post_chat(llama_url: str, body: dict) -> dict:
    req = urllib.request.Request(
        f"{llama_url}/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=CHAT_TIMEOUT_S) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _run_tool(call: dict, config: dict) -> str:
    fn = call.get("function") or {}
    if fn.get("name") != "run_python_task":
        return f"error: unknown tool '{fn.get('name')}'"
    try:
        args = json.loads(fn.get("arguments") or "{}")
    except json.JSONDecodeError:
        return "error: arguments are not valid JSON"
    code = args.get("code")
    if not isinstance(code, str) or not code.strip():
        return "error: `code` must be a non-empty string"
    if len(code) > tool_tasks.MAX_CODE_CHARS:
        return f"error: `code` exceeds {tool_tasks.MAX_CODE_CHARS} characters"
    try:
        timeout_s = max(1, min(tool_tasks.MAX_TIMEOUT_S, int(args.get("timeout_s", tool_tasks.DEFAULT_TIMEOUT_S))))
    except (TypeError, ValueError):
        return "error: `timeout_s` must be an integer"

    ws = config["workspace"]
    started = tool_tasks.start_task(ws, code, timeout_s, config)
    deadline = time.monotonic() + timeout_s + TOOL_WAIT_MARGIN_S
    while True:
        res = tool_tasks.read_result(ws, started["id"])
        if res and res.get("status") == "finished":
            break
        if time.monotonic() > deadline:
            return f"error: task {started['id']} did not finish in time"
        time.sleep(0.5)
    parts = [
        f"status: {'timed out' if res.get('timed_out') else 'ok' if res.get('ok') else 'failed'}",
        f"exit_code: {res.get('exit_code')}",
    ]
    if res.get("error"):
        parts.append(f"error: {res['error']}")
    if res.get("stdout"):
        parts.append(f"--- stdout ---\n{res['stdout']}")
    if res.get("stderr"):
        parts.append(f"--- stderr ---\n{res['stderr']}")
    return "\n".join(parts)


def run_chat(sched: dict, config: dict) -> tuple[str, int]:
    """Returns (reply text, number of tool calls made)."""
    tools = [RUN_PYTHON_TASK_SCHEMA] if sched["use_tools"] and config.get("with_tasks") else None
    messages: list[dict] = [{"role": "user", "content": sched["prompt"]}]
    tool_calls_made = 0
    for rnd in range(MAX_TOOL_ROUNDS + 1):
        # Last round is sent without tools so the model must answer in text.
        body = {"messages": messages, "stream": False}
        if tools and rnd < MAX_TOOL_ROUNDS:
            body["tools"] = tools
        msg = _post_chat(config["llama_url"], body)["choices"][0]["message"]
        calls = msg.get("tool_calls") or []
        if not calls or not (tools and rnd < MAX_TOOL_ROUNDS):
            return msg.get("content") or "", tool_calls_made
        messages.append({"role": "assistant", "content": msg.get("content") or "", "tool_calls": calls})
        for call in calls:
            tool_calls_made += 1
            messages.append({"role": "tool", "tool_call_id": call.get("id", ""), "content": _run_tool(call, config)})
    return "", tool_calls_made  # unreachable: the final round always returns


# -----------------------------------------------------------------------------
# Worker and ticker
# -----------------------------------------------------------------------------
def _execute_job(job: dict, config: dict) -> None:
    ws = config["workspace"]
    name = job["name"]
    record = {"schedule": name, "trigger": job["trigger"], "scheduled_for": job["scheduled_for"],
              "started_at": datetime.datetime.now().isoformat(timespec="seconds")}
    try:
        sched = next((e for e in read_schedules(ws) if e["name"] == name), None)
        # A manual run is an explicit authorization, so it may start a disabled schedule.
        if sched is None or sched["error"] or (not sched["enabled"] and job["trigger"] != "manual"):
            raise RuntimeError("schedule is missing, invalid, or disabled")
        log.info("RADo scheduler: running %s (%s)", name, job["trigger"])
        text, tool_calls = run_chat(sched, config)
        out = resolve_jailed_path(ws, sched["output"])
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text, encoding="utf-8")
        record.update(ok=True, output=sched["output"], tool_calls=tool_calls, error=None)
    except Exception as exc:
        log.warning("RADo scheduler: %s failed: %s", name, exc)
        record.update(ok=False, output=None, tool_calls=0, error=str(exc))
    record["finished_at"] = datetime.datetime.now().isoformat(timespec="seconds")
    _append_run(ws, record)


def _worker() -> None:
    while True:
        job = _queue.get()
        try:
            _execute_job(job, _config)
        except Exception:
            log.exception("RADo scheduler: unexpected error")
        finally:
            _queue.task_done()


def _enqueue(name: str, scheduled_for: str, trigger: str) -> None:
    _queue.put_nowait({"name": name, "scheduled_for": scheduled_for, "trigger": trigger})


def _startup_missed(ws: Path, now: datetime.datetime, schedules: list[dict]) -> None:
    runs = _read_runs(ws)
    for sched in schedules:
        if sched["error"] or not sched["enabled"]:
            continue
        last = _last_cron_slot(runs, sched["name"])
        if last is None:
            continue  # never run before: start from now, don't backfill
        prev = sched["compiled"].latest_at_or_before(now - datetime.timedelta(minutes=1))
        if prev and _iso(prev) > last:
            log.info("RADo scheduler: missed slot %s for %s, running once", _iso(prev), sched["name"])
            _enqueue(sched["name"], _iso(prev), "missed")


def _tick(ws: Path, cursor: list[datetime.datetime], now: datetime.datetime) -> None:
    """Evaluates every minute after `cursor` up to `now`, so a slow tick never skips a minute."""
    try:
        schedules = read_schedules(ws)
        _last_load_error[0] = None
    except Exception as exc:
        if str(exc) != str(_last_load_error[0]):
            log.warning("RADo scheduler: cannot read %s: %s", SCHEDULES_FILE, exc)
            _last_load_error[0] = exc
        cursor[0] = now.replace(second=0, microsecond=0)
        return
    minute = cursor[0] + datetime.timedelta(minutes=1)
    end = now.replace(second=0, microsecond=0)
    while minute <= end:
        for sched in schedules:
            if sched["error"] or not sched["enabled"]:
                continue
            if sched["compiled"].matches(minute):
                try:
                    _enqueue(sched["name"], _iso(minute), "cron")
                except queue.Full:
                    log.warning("RADo scheduler: queue full, dropped %s at %s", sched["name"], _iso(minute))
        minute += datetime.timedelta(minutes=1)
    cursor[0] = end


def _loop() -> None:
    ws = _config["workspace"]
    now = datetime.datetime.now()
    cursor = [now.replace(second=0, microsecond=0) - datetime.timedelta(minutes=1)]
    try:
        _startup_missed(ws, now, read_schedules(ws))
    except Exception as exc:
        log.warning("RADo scheduler: startup check failed: %s", exc)
    while True:
        time.sleep(TICK_S)
        try:
            _tick(ws, cursor, datetime.datetime.now())
        except Exception:
            log.exception("RADo scheduler: tick failed")


def start(config: dict) -> None:
    """Starts the worker and ticker threads once. Config is copied so later CONFIG edits don't race."""
    global _started
    with _start_lock:
        if _started:
            return
        _config.update(config)
        _started = True
    threading.Thread(target=_worker, name="scheduler-worker", daemon=True).start()
    threading.Thread(target=_loop, name="scheduler-ticker", daemon=True).start()


def describe() -> str:
    """One-line status for the startup banner."""
    ws = _config.get("workspace")
    if ws is None:
        return "not started"
    try:
        count = len(read_schedules(ws))
    except Exception as exc:
        return f"{SCHEDULES_FILE} unreadable ({exc})"
    return f"{count} schedule(s) from {SCHEDULES_FILE}; tools {'allowed' if _config.get('with_tasks') else 'off'}"


# -----------------------------------------------------------------------------
# HTTP
# -----------------------------------------------------------------------------
def _view(entry: dict, ws: Path, runs: list[dict], with_tasks: bool, now: datetime.datetime) -> dict:
    last = next((r for r in reversed(runs) if r.get("schedule") == entry["name"]), None)
    next_run = None
    if entry["compiled"] and entry["enabled"]:
        next_run = _iso(entry["compiled"].next_after(now))
    return {
        "name": entry["name"],
        "cron": entry["cron"],
        "enabled": entry["enabled"],
        "use_tools": entry["use_tools"] and with_tasks,
        "output": entry["output"],
        "error": entry["error"],
        "next_run": next_run,
        "last_run": last,
    }


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    ws = config["workspace"]
    if path == "/api/schedules":
        try:
            schedules = read_schedules(ws)
            error = None
        except Exception as exc:
            schedules, error = [], str(exc)
        runs = _read_runs(ws)
        now = datetime.datetime.now()
        handler.send_json(200, {
            "schedules": [_view(e, ws, runs, bool(config.get("with_tasks")), now) for e in schedules],
            "error": error,
            "queued": _queue.qsize(),
        })
        return True
    if path == "/api/schedules/runs":
        import urllib.parse
        qs = urllib.parse.parse_qs(query_str)
        try:
            limit = max(1, min(500, int((qs.get("limit") or ["50"])[0])))
        except ValueError:
            raise ValueError("`limit` must be an integer.")
        handler.send_json(200, {"runs": _read_runs(ws)[-limit:]})
        return True
    return False


def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    if path != "/api/schedules/run-now":
        return False
    body = handler.read_json_body()
    name = body.get("name")
    schedules = {e["name"]: e for e in read_schedules(config["workspace"])}
    entry = schedules.get(name)
    if entry is None:
        raise FileNotFoundError(f"Schedule '{name}' not found.")
    if entry["error"]:
        raise ValueError(f"Schedule '{name}' is invalid: {entry['error']}")
    stamp = _iso(datetime.datetime.now().replace(second=0, microsecond=0))
    try:
        _enqueue(name, stamp, "manual")
    except queue.Full:
        raise ValueError("Scheduler queue is full; try again later.")
    handler.send_json(202, {"queued": name, "trigger": "manual"})
    return True
