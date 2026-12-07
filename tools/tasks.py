"""
Server-side task execution. LLM-written Python scripts run in a constrained
subprocess (see tools/task_runner.py) with workspace file and read-only journal access.

Artifacts per run: workspace/tasks/<id>/{script.py,stdout.txt,stderr.txt,result.json}.
"""

import datetime
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

from tools.files import rel_posix

TASKS_DIRNAME = "tasks"
RUNNER = Path(__file__).resolve().parent / "task_runner.py"
ID_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")
MAX_CODE_CHARS = 200_000
MAX_OUTPUT_CHARS = 64_000
DEFAULT_TIMEOUT_S = 30
MAX_TIMEOUT_S = 120
CPU_SLACK_S = 5


def _tasks_root(ws: Path) -> Path:
    return ws / TASKS_DIRNAME


def _new_id() -> str:
    now = datetime.datetime.now(datetime.timezone.utc)
    return f"{now:%Y%m%d-%H%M%S}-{secrets.token_hex(3)}"


def _task_dir(ws: Path, task_id: str) -> Path:
    if not ID_RE.match(task_id or ""):
        raise ValueError("Invalid task id.")
    return _tasks_root(ws) / task_id


def _read_capped(path: Path) -> tuple[str, bool]:
    if not path.exists():
        return "", False
    data = path.read_text(encoding="utf-8", errors="replace")
    return data[:MAX_OUTPUT_CHARS], len(data) > MAX_OUTPUT_CHARS


def _journal_units(config: dict) -> list[str]:
    return list(config.get("journal_units") or [])


def _write_result(task_dir: Path, result: dict) -> None:
    tmp = task_dir / "result.json.tmp"
    tmp.write_text(json.dumps(result, indent=2), encoding="utf-8")
    os.replace(tmp, task_dir / "result.json")


def _execute(ws: Path, task_dir: Path, task_id: str, timeout_s: int, config: dict) -> None:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
        "PYTHONDONTWRITEBYTECODE": "1",
        "RADO_WORKSPACE": str(ws),
        "RADO_TASK_DIR": str(task_dir),
        "RADO_JOURNAL_UNITS": ",".join(_journal_units(config)),
        "RADO_CPU_SECONDS": str(timeout_s + CPU_SLACK_S),
    }
    started = time.monotonic()
    timed_out = False
    try:
        with (task_dir / "stdout.txt").open("w", encoding="utf-8") as out, \
                (task_dir / "stderr.txt").open("w", encoding="utf-8") as err:
            proc = subprocess.Popen(
                [sys.executable, "-B", "-E", "-s", str(RUNNER), str(task_dir / "script.py")],
                cwd=str(task_dir), env=env, stdin=subprocess.DEVNULL,
                stdout=out, stderr=err,
            )
            try:
                exit_code = proc.wait(timeout=timeout_s)
            except subprocess.TimeoutExpired:
                timed_out = True
                proc.kill()
                proc.wait()
                exit_code = None
        error = None
    except OSError as exc:
        exit_code = None
        error = f"Failed to start task runner: {exc}"

    stdout, stdout_truncated = _read_capped(task_dir / "stdout.txt")
    stderr, stderr_truncated = _read_capped(task_dir / "stderr.txt")
    _write_result(task_dir, {
        "id": task_id,
        "status": "finished",
        "name": rel_posix(ws, task_dir),
        "ok": exit_code == 0 and not timed_out,
        "exit_code": exit_code,
        "timed_out": timed_out,
        "error": error,
        "duration_ms": int((time.monotonic() - started) * 1000),
        "stdout": stdout,
        "stdout_truncated": stdout_truncated,
        "stderr": stderr,
        "stderr_truncated": stderr_truncated,
        "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    })


def start_task(ws: Path, code: str, timeout_s: int, config: dict) -> dict:
    task_id = _new_id()
    task_dir = _task_dir(ws, task_id)
    task_dir.mkdir(parents=True, exist_ok=False)
    (task_dir / "script.py").write_text(code, encoding="utf-8")
    threading.Thread(
        target=_execute, args=(ws, task_dir, task_id, timeout_s, dict(config)), daemon=True,
    ).start()
    return {"id": task_id, "status": "running", "name": rel_posix(ws, task_dir)}


def list_tasks(ws: Path) -> list[dict]:
    root = _tasks_root(ws)
    if not root.is_dir():
        return []
    entries = []
    for child in sorted(root.iterdir(), reverse=True):
        if child.is_dir() and ID_RE.match(child.name):
            status = "finished" if (child / "result.json").exists() else "running"
            entries.append({"id": child.name, "status": status})
    return entries


def read_result(ws: Path, task_id: str) -> dict | None:
    task_dir = _task_dir(ws, task_id)
    path = task_dir / "result.json"
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    if task_dir.is_dir():
        return {"id": task_id, "status": "running"}
    return None


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    if not config.get("with_tasks"):
        return False
    ws = config["workspace"]
    if path == "/api/tasks":
        handler.send_json(200, {"tasks": list_tasks(ws)})
        return True

    if path == "/api/tasks/result":
        qs = urllib.parse.parse_qs(query_str)
        task_id = (qs.get("id") or [""])[0]
        result = read_result(ws, task_id)
        if result is None:
            handler.send_json(404, {"error": f"Task '{task_id}' not found."})
        else:
            handler.send_json(200, result)
        return True

    return False


def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    if not config.get("with_tasks") or path != "/api/tasks/run":
        return False
    body = handler.read_json_body()
    code = body.get("code")
    if not isinstance(code, str) or not code.strip():
        raise ValueError("`code` must be a non-empty string.")
    if len(code) > MAX_CODE_CHARS:
        raise ValueError(f"`code` exceeds {MAX_CODE_CHARS} characters.")
    timeout_raw = body.get("timeout_s", DEFAULT_TIMEOUT_S)
    if isinstance(timeout_raw, bool) or not isinstance(timeout_raw, (int, float)):
        raise ValueError("`timeout_s` must be a number.")
    timeout_s = max(1, min(MAX_TIMEOUT_S, int(timeout_raw)))
    handler.send_json(202, start_task(config["workspace"], code, timeout_s, config))
    return True
