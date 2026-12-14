"""
Server-side task execution. LLM-written Python scripts run in a constrained
subprocess (see tools/task_runner.py) with workspace file and read-only journal access.

A task is identified by its name, which the caller chooses. The latest run's artifacts live in
workspace/tasks/<name>/{script.py,stdout.txt,stderr.txt,result.json}, so the paths can be worked
out from the name alone. Running the name again moves them to tasks/<name>/previous/1/ and shifts
older runs to previous/2/ and so on; only the last KEEP_PREVIOUS earlier runs are kept.
"""

import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import zlib
from pathlib import Path

from tools.jail import JailError, rel_posix, resolve_jailed_path

TASKS_DIRNAME = "tasks"
RUNNER = Path(__file__).resolve().parent / "task_runner.py"
NAME_MAX = 64
NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._-]{0,%d}$" % (NAME_MAX - 1))
RUN_FILES = ("script.py", "stdout.txt", "stderr.txt", "result.json")
ARTIFACTS = RUN_FILES + ("result.json.tmp",)
PREVIOUS_DIRNAME = "previous"
KEEP_PREVIOUS = 4
MAX_CODE_CHARS = 200_000
MAX_OUTPUT_CHARS = 64_000
DEFAULT_TIMEOUT_S = 30
MAX_TIMEOUT_S = 120
CPU_SLACK_S = 5


def _tasks_root(ws: Path) -> Path:
    return ws / TASKS_DIRNAME


_running: set[str] = set()  # resolved task directories with a live run in this process
_running_lock = threading.Lock()


def task_name(raw, code: str) -> str:
    """The task's name as a directory name: each run of other characters becomes `-`.
    Without a name, one is derived from the code, so the same script reuses the same task."""
    if raw is None or raw == "":
        return f"task-{zlib.crc32(code.encode('utf-8', 'replace')):08x}"
    if not isinstance(raw, str):
        raise ValueError("`name` must be a string.")
    name = re.sub(r"[^A-Za-z0-9._-]+", "-", raw).strip("-.")[:NAME_MAX].rstrip("-.")
    if not name:
        raise ValueError("`name` must contain letters or digits.")
    return name


def _task_dir(ws: Path, task_id: str) -> Path:
    if not NAME_RE.match(task_id or ""):
        raise ValueError("Invalid task name.")
    return resolve_jailed_path(ws, f"{TASKS_DIRNAME}/{task_id}", allow_dir=True)


def _is_running(task_dir: Path) -> bool:
    with _running_lock:
        return str(task_dir) in _running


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

    _write_result(task_dir, _finished(ws, task_dir, task_id, exit_code=exit_code, timed_out=timed_out, error=error,
                                      duration_ms=int((time.monotonic() - started) * 1000)))


def _finished(ws: Path, task_dir: Path, task_id: str, *, exit_code, timed_out: bool, error, duration_ms) -> dict:
    rel = rel_posix(ws, task_dir)
    stdout, stdout_truncated = _read_capped(resolve_jailed_path(ws, f"{rel}/stdout.txt"))
    stderr, stderr_truncated = _read_capped(resolve_jailed_path(ws, f"{rel}/stderr.txt"))
    return {
        "id": task_id,
        "status": "finished",
        "dir": rel,
        "ok": exit_code == 0 and not timed_out,
        "exit_code": exit_code,
        "timed_out": timed_out,
        "error": error,
        "duration_ms": duration_ms,
        "stdout": stdout,
        "stdout_truncated": stdout_truncated,
        "stderr": stderr,
        "stderr_truncated": stderr_truncated,
        "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }


def _run(ws: Path, task_dir: Path, task_id: str, timeout_s: int, config: dict) -> None:
    try:
        _execute(ws, task_dir, task_id, timeout_s, config)
    finally:
        with _running_lock:
            _running.discard(str(task_dir))


def _archive_last_run(task_dir: Path) -> None:
    """Moves the last run's files to previous/1/, shifting older runs up one and dropping the one past KEEP_PREVIOUS."""
    if not (task_dir / "script.py").exists():
        return
    previous = task_dir / PREVIOUS_DIRNAME
    slots = [previous / str(n) for n in range(1, KEEP_PREVIOUS + 1)]
    for path in (previous, *slots):
        # Renaming or deleting through a link would touch whatever it points at.
        if path.is_symlink():
            raise JailError(f"Symbolic link in the task directory: {path.relative_to(task_dir).as_posix()}")
    previous.mkdir(exist_ok=True)
    if slots[-1].exists():
        shutil.rmtree(slots[-1])
    for n in range(KEEP_PREVIOUS - 1, 0, -1):
        if slots[n - 1].exists():
            slots[n - 1].rename(slots[n])
    slots[0].mkdir()
    for fname in RUN_FILES:
        if (task_dir / fname).exists():
            (task_dir / fname).rename(slots[0] / fname)


def start_task(ws: Path, name: str, code: str, timeout_s: int, config: dict) -> dict:
    """Starts the task `name`. Its previous run is archived first; other files in its directory are left alone."""
    task_dir = _task_dir(ws, name)
    with _running_lock:
        if str(task_dir) in _running:
            raise ValueError(f"Task '{name}' is still running. Wait for it to finish or use another name.")
        _running.add(str(task_dir))
    try:
        try:
            task_dir.mkdir(parents=True, exist_ok=True)
        except (FileExistsError, NotADirectoryError) as exc:
            raise ValueError(f"'{TASKS_DIRNAME}/{name}' is not a directory.") from exc
        for artifact in ARTIFACTS:
            # A link planted in the task directory must not redirect a write outside the workspace.
            resolve_jailed_path(ws, f"{TASKS_DIRNAME}/{name}/{artifact}")
        try:
            _archive_last_run(task_dir)
        except OSError as exc:
            raise ValueError(f"Could not move the previous run of task '{name}' to {PREVIOUS_DIRNAME}/: {exc}") from exc
        (task_dir / "result.json").unlink(missing_ok=True)
        (task_dir / "script.py").write_text(code, encoding="utf-8")
        threading.Thread(target=_run, args=(ws, task_dir, name, timeout_s, dict(config)), daemon=True).start()
    except BaseException:
        with _running_lock:
            _running.discard(str(task_dir))
        raise
    return {"id": name, "status": "running", "dir": rel_posix(ws, task_dir)}


def _started_at(task_dir: Path) -> float:
    try:
        return (task_dir / "script.py").stat().st_mtime
    except OSError:
        return 0.0


def list_tasks(ws: Path) -> list[dict]:
    root = _tasks_root(ws)
    if not root.is_dir():
        return []
    dirs = [child for child in root.iterdir() if child.is_dir() and NAME_RE.match(child.name)]
    dirs.sort(key=lambda d: (_started_at(d), d.name), reverse=True)
    return [{"id": d.name, "status": "running" if _is_running(d.resolve()) else "finished"} for d in dirs]


def read_result(ws: Path, task_id: str) -> dict | None:
    task_dir = _task_dir(ws, task_id)
    if not task_dir.is_dir():
        return None
    if _is_running(task_dir):
        return {"id": task_id, "status": "running"}
    path = resolve_jailed_path(ws, f"{TASKS_DIRNAME}/{task_id}/result.json")
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return _finished(ws, task_dir, task_id, exit_code=None, timed_out=False, duration_ms=None,
                     error="Interrupted: the server stopped before this task finished.")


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
    name = task_name(body.get("name"), code)
    handler.send_json(202, start_task(config["workspace"], name, code, timeout_s, config))
    return True
