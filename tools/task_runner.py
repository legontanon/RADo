"""
Sandboxed runner for RADo tasks. Started by tools/tasks.py as a child process:

    python -B -E -s tools/task_runner.py <script.py>

Environment: RADO_WORKSPACE, RADO_TASK_DIR, RADO_JOURNAL_UNITS, RADO_CPU_SECONDS.

This is a guardrail, not a hard security boundary. Native code (ctypes) and
similar escapes are blocked by the audit hook, but a determined script running
in-process can still be unsafe. Use a namespace or container sandbox for hostile code.

The script gets a `rado` module with jailed workspace file helpers and read-only journal access.
"""

import os
import resource
import runpy
import sys
import types
from pathlib import Path

RUNNER = Path(__file__).resolve()
REPO_ROOT = RUNNER.parent.parent
sys.path.insert(0, str(REPO_ROOT))

from tools import files as tool_files  # noqa: E402
from tools import jail as tool_jail  # noqa: E402
from tools import sysjournal as tool_sysjournal  # noqa: E402

MEMORY_LIMIT_BYTES = 512 * 1024 * 1024
FILE_SIZE_LIMIT_BYTES = 50 * 1024 * 1024
OPEN_FILES_LIMIT = 64
READ_MAX_CHARS = 100_000
ALLOWED_DEVICE_READS = {"/dev/null", "/dev/urandom"}
WRITE_PATH_EVENTS = {
    "os.remove": (0,), "os.rmdir": (0,), "os.mkdir": (0,), "os.chmod": (0,),
    "os.chown": (0,), "os.truncate": (0,), "os.utime": (0,), "os.mknod": (0,),
    "os.rename": (0, 1), "os.replace": (0, 1), "os.link": (0, 1), "os.symlink": (0, 1),
    "shutil.rmtree": (0,),
}
BLOCKED_EVENT_PREFIXES = ("socket.", "ctypes.", "os.system", "os.exec", "os.spawn", "os.posix_spawn", "os.fork", "pty.")

WORKSPACE_REAL = os.path.realpath(os.environ["RADO_WORKSPACE"])
WORKSPACE_PATH = Path(os.environ["RADO_WORKSPACE"])
READ_ROOTS = tuple({
    WORKSPACE_REAL,
    *(os.path.realpath(p) for p in (sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix)),
})
_helper_state = {"journal": False}


def _under(path: str, roots) -> bool:
    return any(path == root or path.startswith(root.rstrip(os.sep) + os.sep) for root in roots)


def _real(path) -> str:
    return os.path.realpath(os.fsdecode(path))


def _audit_hook(event: str, args: tuple) -> None:
    if event in ("os.listdir", "os.scandir"):
        path = args[0]
        if isinstance(path, int):
            raise PermissionError("Directory listing by file descriptor is disabled in the task sandbox.")
        if not _under(_real(path if path is not None else "."), READ_ROOTS):
            raise PermissionError(f"Directory listings outside the workspace are not allowed: {path}")
        return

    if event == "open":
        path, mode, flags = args
        if isinstance(path, int):
            return
        real = _real(path)
        writing = (isinstance(mode, str) and any(c in mode for c in "wax+")) or (
            isinstance(flags, int)
            and flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)
        )
        if writing:
            if not _under(real, (WORKSPACE_REAL,)):
                raise PermissionError(f"Writes are only allowed inside the workspace: {path}")
        elif not (_under(real, READ_ROOTS) or real in ALLOWED_DEVICE_READS):
            raise PermissionError(f"Reads outside the workspace are not allowed: {path}")
        return

    if event in WRITE_PATH_EVENTS:
        for idx in WRITE_PATH_EVENTS[event]:
            if idx < len(args) and isinstance(args[idx], (str, bytes, os.PathLike)):
                if not _under(_real(args[idx]), (WORKSPACE_REAL,)):
                    raise PermissionError(f"Modifying paths outside the workspace is not allowed: {args[idx]!r}")
        return

    if event == "subprocess.Popen" and _helper_state["journal"]:
        argv = args[1]
        if isinstance(argv, (list, tuple)) and argv and argv[0] == "journalctl":
            return

    if event.startswith("subprocess.") or event.startswith(BLOCKED_EVENT_PREFIXES):
        raise PermissionError(f"Operation '{event}' is disabled in the task sandbox.")


# ---- `rado` helper module exposed to task scripts -------------------------

def _jail(name: str) -> Path:
    return tool_jail.resolve_jailed_path(WORKSPACE_PATH, name)


def _files_list() -> list:
    return tool_files.list_workspace_files(WORKSPACE_PATH)


def _files_read(name: str, start_line: int = None, end_line: int = None) -> str:
    lines = _jail(name).read_text(encoding="utf-8").splitlines()
    if start_line is not None or end_line is not None:
        start = max(1, start_line or 1)
        end = min(len(lines), end_line or len(lines))
        lines = lines[start - 1:end]
    return "\n".join(lines)[:READ_MAX_CHARS]


def _files_write(name: str, content: str) -> str:
    target = _jail(name)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return tool_jail.rel_posix(WORKSPACE_PATH, target)


def _files_append(name: str, content: str) -> str:
    target = _jail(name)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("a", encoding="utf-8") as fh:
        fh.write(content)
    return tool_jail.rel_posix(WORKSPACE_PATH, target)


def _files_patch(name: str, find: str, replace: str, replace_all: bool = False) -> int:
    target = _jail(name)
    text = target.read_text(encoding="utf-8")
    count = text.count(find)
    if count == 0:
        raise ValueError(f"No match for {find!r} in {name}.")
    if count > 1 and not replace_all:
        raise ValueError(f"{count} matches for {find!r} in {name}; pass replace_all=True to replace all.")
    target.write_text(text.replace(find, replace), encoding="utf-8")
    return count


def _files_delete(name: str) -> None:
    _jail(name).unlink()


def _journal_read(unit: str = None, lines: int = 200, since: str = "", priority: str = "", grep: str = "") -> list[str]:
    allowed = [u for u in os.environ.get("RADO_JOURNAL_UNITS", "").split(",") if u]
    unit = unit or (allowed[0] if allowed else "")
    if unit not in allowed:
        raise PermissionError(f"Unit '{unit}' is not allowed. Allowed: {', '.join(allowed) or 'none'}.")
    count = max(1, min(tool_sysjournal.MAX_LINES, int(lines)))
    _helper_state["journal"] = True
    try:
        rows = tool_sysjournal.read_journal(unit, since, priority, grep)
    finally:
        _helper_state["journal"] = False
    return rows[-count:]


def _build_rado_module() -> types.ModuleType:
    module = types.ModuleType("rado")
    module.files = types.SimpleNamespace(
        list=_files_list, read=_files_read, write=_files_write,
        append=_files_append, patch=_files_patch, delete=_files_delete,
    )
    module.journal = types.SimpleNamespace(read=_journal_read)
    return module


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: task_runner.py <script.py>")
    script = sys.argv[1]

    cpu_seconds = int(os.environ.get("RADO_CPU_SECONDS", "35"))
    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds))
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT_BYTES, MEMORY_LIMIT_BYTES))
    resource.setrlimit(resource.RLIMIT_FSIZE, (FILE_SIZE_LIMIT_BYTES, FILE_SIZE_LIMIT_BYTES))
    resource.setrlimit(resource.RLIMIT_NOFILE, (OPEN_FILES_LIMIT, OPEN_FILES_LIMIT))

    sys.modules["rado"] = _build_rado_module()
    # Stop stdlib mimetypes from reading system files (e.g. /etc/mime.types), which the audit hook would block.
    import mimetypes
    mimetypes.knownfiles = []
    mimetypes.init([])
    sys.addaudithook(_audit_hook)
    sys.argv = [script]
    runpy.run_path(script, run_name="__main__")


if __name__ == "__main__":
    main()
