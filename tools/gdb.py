"""Read-only, allowlisted GDB operations on an existing core dump."""

import os
import re
import secrets
import selectors
import subprocess
import time
from pathlib import Path

TIMEOUT_S = 30
MAX_OUTPUT_BYTES = 1024 * 1024
MAX_COMMANDS = 20
COMMAND_RE = re.compile(
    r"(?:info (?:threads|registers|frame|locals|args|sharedlibrary|files)"
    r"|(?:bt|backtrace)(?: (?:full|[1-9][0-9]{0,3}))?"
    r"|thread apply all (?:bt|backtrace)(?: (?:full|[1-9][0-9]{0,3}))?"
    r"|thread [1-9][0-9]{0,5}|frame [0-9]{1,5})"
)


def _file_path(value, label: str) -> Path:
    if not isinstance(value, str) or not value or any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise ValueError(f"'{label}' must be a non-empty file path.")
    path = Path(value).expanduser().resolve(strict=True)
    if not path.is_file():
        raise ValueError(f"'{label}' must be a regular file.")
    return path


def analyze(core, executable, commands) -> str:
    core_path = _file_path(core, "core")
    exe_path = _file_path(executable, "executable")
    if not isinstance(commands, list) or not 1 <= len(commands) <= MAX_COMMANDS:
        raise ValueError(f"'commands' must contain 1-{MAX_COMMANDS} allowlisted GDB commands.")
    if any(not isinstance(cmd, str) or not COMMAND_RE.fullmatch(cmd) for cmd in commands):
        raise ValueError("A GDB command is not allowlisted. See the gdb_analyze tool description.")

    marker = "__RADO_GDB_" + secrets.token_hex(16) + "__"
    files_marker = marker + "_FILES"
    cmd = [
        "gdb", "-nx", "-nh", "-q", "-batch",
        "-iex", "set auto-load off",
        "-iex", "set debuginfod enabled off",
        "-iex", "set pagination off",
        "-iex", "set print raw-values on",
        f"--se={exe_path}", f"--core={core_path}",
        "-ex", f"echo \\n{files_marker}\\n", "-ex", "info files",
        "-ex", f"echo \\n{marker}\\n",
    ]
    for command in commands:
        cmd.extend(("-ex", command))
    env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": os.devnull,
           "LC_ALL": "C", "DEBUGINFOD_URLS": ""}
    with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, env=env) as proc:
        output = bytearray()
        deadline = time.monotonic() + TIMEOUT_S
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise TimeoutError("GDB timed out.")
                    chunk = os.read(proc.stdout.fileno(), min(65536, MAX_OUTPUT_BYTES + 1 - len(output)))
                    if not chunk:
                        break
                    output.extend(chunk)
                    if len(output) > MAX_OUTPUT_BYTES:
                        raise RuntimeError(f"GDB output exceeded {MAX_OUTPUT_BYTES} bytes.")
            if proc.wait(timeout=max(0.01, deadline - time.monotonic())) != 0:
                raise RuntimeError(f"GDB failed: {output.decode('utf-8', errors='replace').strip()}")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    text = output.decode("utf-8", errors="replace")
    startup, found_files, rest = text.partition(files_marker)
    files, found_commands, result = rest.partition(marker)
    if not found_files or not found_commands or not any(
        line.lstrip().startswith("Local core dump file:") for line in files.splitlines()
    ):
        raise ValueError(f"GDB could not load the core dump: {startup.strip() or 'no core was loaded.'}")
    return "\n\n".join(part.strip() for part in (startup, result) if part.strip())


def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    if path != "/api/gdb":
        return False
    if not config.get("with_gdb"):
        handler.send_json(403, {"error": "GDB analysis is disabled (start with --with-gdb)."})
        return True
    body = handler.read_json_body()
    try:
        result = analyze(body.get("core"), body.get("executable"), body.get("commands"))
    except FileNotFoundError as exc:
        handler.send_json(404, {"error": f"File or GDB not found: {exc}"})
    except ValueError as exc:
        handler.send_json(400, {"error": str(exc)})
    except TimeoutError as exc:
        handler.send_json(504, {"error": str(exc)})
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
        handler.send_json(502, {"error": f"GDB failed: {exc}"})
    else:
        handler.send_json(200, {"output": result})
    return True
