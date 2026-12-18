"""
commands.py — user-defined shell commands offered to the model as tools (opt-in: --with-commands).

The user defines commands in the settings tab or by editing rado_commands.json in the server's working
directory. A command is a `sh -c` template plus declared arguments. The model supplies only argument
values, and a text value is refused unless it is made of letters, digits and `: . _ - /`, does not start
with `-` and has no `..` path segment. Nothing the model sends can therefore add shell syntax or options.

Template syntax in a definition:
  #${arg}          the value of a text argument
  #?{arg:text}     `text` when the flag is true (for a text argument: when it has a value)
  #!{arg:text}     `text` when the flag is false (for a text argument: when it has no value)
  ##${  ##?{  ##!{ a literal `#${`, `#?{`, `#!{`
`text` may hold further expansions and blocks; any other braces in it must be balanced.

Every command also accepts `stdout` and `stderr` (a workspace file that receives the stream instead of
the tool result) and `max_output` (inline limit in chars; the server's setting by default).

A command is offered to the model only while it is enabled, and it can be enabled only when problems()
finds nothing wrong with it. Commands run in the workspace directory but are not confined to it.

Endpoints (403 unless the server runs with --with-commands):
  GET    /api/commands                  {file, commands: [{name, description, definition, args, timeout_s, enabled, problems}]}
  PUT    /api/commands/<name>           create or replace; body {name?, description, definition, args, timeout_s?, enabled?}
  PATCH  /api/commands/<name>/enabled   {enabled}
  DELETE /api/commands/<name>
"""

import json
import logging
import os
import re
import selectors
import signal
import subprocess
import threading
import time
import urllib.parse
from pathlib import Path

from tools.jail import rel_posix, resolve_jailed_path

FILE_NAME = "rado_commands.json"
PREFIX = "/api/commands"
DISABLED = "User commands are disabled (start the server with --with-commands)."
BUILTIN_SCHEMAS = Path(__file__).with_name("chat_tool_schemas.json")

NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,47}")
ARG_NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,31}")
IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
VALUE_RE = re.compile(r"[A-Za-z0-9:._/-]+")
ARG_TYPES = ("text", "flag")
COMMON_ARGS = ("stdout", "stderr", "max_output")
MAX_VALUE_CHARS = 1024
DEFAULT_TIMEOUT_S = 30
MAX_TIMEOUT_S = 600
MAX_INLINE_BYTES = 1024 * 1024
DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024
POLL_S = 0.2

VALUE_RULES = ("Text arguments accept only letters, digits and : . _ - / (no spaces or quotes); "
               "they cannot start with '-' or contain a '..' path segment.")
COMMON_SCHEMA = {
    "stdout": {"type": "string", "description": "Optional workspace file name. The command's stdout is written to it instead of being returned."},
    "stderr": {"type": "string", "description": "Optional workspace file name. The command's stderr is written to it instead of being returned."},
    "max_output": {"type": "integer", "description": "Optional limit in chars for the output returned inline (default: the server setting). Larger output is saved to outputs/."},
}

_lock = threading.Lock()
_builtin_names: frozenset | None = None


class TemplateError(ValueError):
    """A command definition that cannot be parsed."""


# -----------------------------------------------------------------------------
# Definition templates
# -----------------------------------------------------------------------------
def parse_template(text: str) -> list:
    """Parses a definition into nodes: ("text", s), ("arg", name), ("if" | "unless", name, nodes)."""
    return _parse(text, 0, "")[0]


def _parse(text: str, pos: int, block: str) -> tuple[list, int]:
    """Parses from `pos`. Inside a conditional, `block` describes its opening and parsing ends at its closing brace."""
    nodes: list = []
    buf: list[str] = []
    depth = 0

    def flush() -> None:
        if buf:
            nodes.append(("text", "".join(buf)))
            buf.clear()

    while pos < len(text):
        ch = text[pos]
        if ch == "#":
            if text[pos + 1:pos + 2] == "#" and text[pos + 2:pos + 4] in ("${", "?{", "!{"):
                buf.append("#")  # escaped: the marker that follows is ordinary text
                pos += 2
                continue
            marker = text[pos:pos + 3]
            if marker in ("#${", "#?{", "#!{"):
                match = IDENT_RE.match(text, pos + 3)
                if not match:
                    raise TemplateError(f"expected an argument name after '{marker}' at character {pos + 1}.")
                name, end = match.group(), match.end()
                if marker == "#${":
                    if text[end:end + 1] != "}":
                        raise TemplateError(f"'{marker}{name}' at character {pos + 1} is not closed with '}}'.")
                    flush()
                    nodes.append(("arg", name))
                    pos = end + 1
                    continue
                if text[end:end + 1] != ":":
                    raise TemplateError(f"expected ':' after '{marker}{name}' at character {pos + 1}.")
                body, pos = _parse(text, end + 1, f"'{marker}{name}:' at character {pos + 1}")
                flush()
                nodes.append(("unless" if marker == "#!{" else "if", name, body))
                continue
        if block:
            if ch == "{":
                depth += 1
            elif ch == "}":
                if depth == 0:
                    flush()
                    return nodes, pos + 1
                depth -= 1
        buf.append(ch)
        pos += 1
    if block:
        raise TemplateError(f"{block} is not closed with '}}'.")
    flush()
    return nodes, pos


def _references(nodes: list):
    for node in nodes:
        if node[0] == "text":
            continue
        yield node[0], node[1]
        if node[0] != "arg":
            yield from _references(node[2])


def render(nodes: list, values: dict) -> str:
    """The shell command line for `values` (text arguments as strings, flags as booleans)."""
    out = []
    for node in nodes:
        if node[0] == "text":
            out.append(node[1])
        elif node[0] == "arg":
            out.append(values[node[1]])
        elif bool(values[node[1]]) == (node[0] == "if"):
            out.append(render(node[2], values))
    return "".join(out)


# -----------------------------------------------------------------------------
# Command records
# -----------------------------------------------------------------------------
def _field(raw: dict, key: str, kind: type, default, label: str):
    value = raw.get(key, default)
    # bool is an int subclass; a JSON true must not pass as a number.
    if not isinstance(value, kind) or (kind is int and isinstance(value, bool)):
        raise ValueError(f"{label}`{key}` must be {'true or false' if kind is bool else 'a whole number' if kind is int else 'a string'}.")
    return value


def _normalize_arg(raw) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("Each argument must be an object.")
    name = raw.get("name")
    if not isinstance(name, str) or not ARG_NAME_RE.fullmatch(name):
        raise ValueError(f"Invalid argument name {name!r}: use up to 32 letters, digits and '_', not starting with a digit.")
    label = f"Argument '{name}': "
    kind = raw.get("type", "text")
    if kind not in ARG_TYPES:
        raise ValueError(f"{label}`type` must be 'text' or 'flag'.")
    default = raw.get("default")
    if default is None:
        default = False if kind == "flag" else ""
    if not isinstance(default, bool if kind == "flag" else str):
        raise ValueError(f"{label}`default` must be {'true or false' if kind == 'flag' else 'a string'}.")
    return {"name": name, "description": _field(raw, "description", str, "", label), "type": kind,
            "mandatory": _field(raw, "mandatory", bool, False, label), "default": default}


def normalize(raw) -> dict:
    """A command record in its stored shape. Raises ValueError for a record that cannot be stored at all;
    one that can be stored but not run is reported by problems()."""
    if not isinstance(raw, dict):
        raise ValueError("A command must be an object.")
    name = raw.get("name")
    if not isinstance(name, str) or not NAME_RE.fullmatch(name):
        raise ValueError(f"Invalid command name {name!r}: use up to 48 letters, digits and '_', not starting with a digit.")
    args = raw.get("args", [])
    if not isinstance(args, list):
        raise ValueError("`args` must be a list.")
    timeout_s = _field(raw, "timeout_s", int, DEFAULT_TIMEOUT_S, "")
    if not 1 <= timeout_s <= MAX_TIMEOUT_S:
        raise ValueError(f"`timeout_s` must be between 1 and {MAX_TIMEOUT_S}.")
    return {"name": name, "description": _field(raw, "description", str, "", ""),
            "definition": _field(raw, "definition", str, "", ""), "args": [_normalize_arg(a) for a in args],
            "timeout_s": timeout_s, "enabled": _field(raw, "enabled", bool, False, "")}


def _builtin_tool_names() -> frozenset:
    global _builtin_names
    if _builtin_names is None:
        _builtin_names = frozenset(t["function"]["name"] for t in json.loads(BUILTIN_SCHEMAS.read_text(encoding="utf-8")))
    return _builtin_names


def problems(cmd: dict) -> list[str]:
    """Why a normalized command cannot be enabled; empty when it can."""
    found = []
    if cmd["name"] in _builtin_tool_names():
        found.append(f"The name '{cmd['name']}' is taken by a built-in tool.")
    if not cmd["description"].strip():
        found.append("A description is required.")
    types: dict[str, str] = {}
    for arg in cmd["args"]:
        if arg["name"] in COMMON_ARGS:
            found.append(f"Argument name '{arg['name']}' is reserved: stdout, stderr and max_output are added to every command.")
        elif arg["name"] in types:
            found.append(f"Argument '{arg['name']}' is declared more than once.")
        types.setdefault(arg["name"], arg["type"])
        if arg["type"] == "text" and "\x00" in arg["default"]:
            found.append(f"Argument '{arg['name']}': the default contains a NUL character.")
    if not cmd["definition"].strip():
        found.append("The definition is empty.")
    elif "\x00" in cmd["definition"]:
        found.append("The definition contains a NUL character.")
    else:
        try:
            nodes = parse_template(cmd["definition"])
        except TemplateError as exc:
            found.append(f"Definition: {exc}")
        else:
            for kind, name in _references(nodes):
                if name not in types:
                    found.append(f"The definition uses '{name}', which is not a declared argument.")
                elif kind == "arg" and types[name] == "flag":
                    found.append(f"'#${{{name}}}' expands a flag; use '#?{{{name}:...}}' or '#!{{{name}:...}}'.")
    return list(dict.fromkeys(found))


def _view(cmd: dict) -> dict:
    found = problems(cmd)
    return {**cmd, "enabled": cmd["enabled"] and not found, "problems": found}


# -----------------------------------------------------------------------------
# Storage
# -----------------------------------------------------------------------------
def commands_file(config: dict) -> Path:
    return Path(config.get("commands_file") or FILE_NAME)


def _read(config: dict) -> list[dict]:
    """The stored commands. Raises ValueError if the file cannot be used; it is then left untouched."""
    path = commands_file(config)
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return []
    except OSError as exc:
        raise ValueError(f"Cannot read {path}: {exc}") from exc
    if not text.strip():
        return []
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{path.name} is not valid JSON: {exc}") from exc
    items = data.get("commands") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise ValueError(f"{path.name} must be an object with a \"commands\" list.")
    commands: list[dict] = []
    for number, raw in enumerate(items, 1):
        try:
            cmd = normalize(raw)
        except ValueError as exc:
            raise ValueError(f"{path.name}, command {number}: {exc}") from exc
        if any(c["name"] == cmd["name"] for c in commands):
            raise ValueError(f"{path.name}: the name '{cmd['name']}' is used more than once.")
        commands.append(cmd)
    return commands


def _write(config: dict, commands: list[dict]) -> None:
    path = commands_file(config)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps({"commands": commands}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _index(commands: list[dict], name: str) -> int:
    for i, cmd in enumerate(commands):
        if cmd["name"] == name:
            return i
    raise FileNotFoundError(f"Command '{name}' not found.")


def list_commands(config: dict) -> list[dict]:
    """Every stored command with its `problems`; `enabled` is true only for a command without any."""
    return [_view(cmd) for cmd in _read(config)]


def save_command(config: dict, name: str, body: dict) -> dict:
    """Creates or replaces `name` (renaming it when the body carries another name). A command with
    problems is stored disabled. `enabled` keeps its current value when the body omits it."""
    with _lock:
        commands = _read(config)
        try:
            index = _index(commands, name)
        except FileNotFoundError:
            index = None
        raw = {**body, "name": body["name"] if "name" in body else name}
        if "enabled" not in raw:
            raw["enabled"] = commands[index]["enabled"] if index is not None else False
        cmd = normalize(raw)
        if cmd["name"] != name and any(c["name"] == cmd["name"] for c in commands):
            raise ValueError(f"A command named '{cmd['name']}' already exists.")
        cmd["enabled"] = cmd["enabled"] and not problems(cmd)
        if index is None:
            commands.append(cmd)
        else:
            commands[index] = cmd
        _write(config, commands)
        return _view(cmd)


def set_enabled(config: dict, name: str, enabled) -> dict:
    if not isinstance(enabled, bool):
        raise ValueError("`enabled` must be true or false.")
    with _lock:
        commands = _read(config)
        cmd = commands[_index(commands, name)]
        if enabled:
            found = problems(cmd)
            if found:
                raise ValueError(f"Command '{name}' cannot be enabled: {' '.join(found)}")
        cmd["enabled"] = enabled
        _write(config, commands)
        return _view(cmd)


def delete_command(config: dict, name: str) -> None:
    with _lock:
        commands = _read(config)
        del commands[_index(commands, name)]
        _write(config, commands)


def _log(config: dict, level: int, msg: str) -> None:
    emit = config.get("log")
    if emit:
        emit(level, msg)


def enabled_commands(config: dict) -> list[dict]:
    """Commands the model may call. An unusable file disables them all rather than failing the chat."""
    if not config.get("with_commands"):
        return []
    try:
        return [cmd for cmd in list_commands(config) if cmd["enabled"]]
    except ValueError as exc:
        _log(config, logging.WARNING, f"User commands are unavailable: {exc}")
        return []


def describe(config: dict) -> str:
    if not config.get("with_commands"):
        return "disabled (--with-commands to enable)"
    path = commands_file(config)
    try:
        commands = list_commands(config)
    except ValueError as exc:
        return f"enabled, but unusable: {exc}"
    return f"{sum(c['enabled'] for c in commands)} of {len(commands)} enabled in {path}"


# -----------------------------------------------------------------------------
# Tool schemas
# -----------------------------------------------------------------------------
def _describe_arg(arg: dict) -> str:
    text = arg["description"].strip()
    if arg["mandatory"]:
        return text
    if arg["type"] == "flag":
        default = f"(default: {'true' if arg['default'] else 'false'})"
    else:
        default = f"(default: {arg['default']})" if arg["default"] else ""
    return " ".join(part for part in (text, default) if part)


def tool_schema(cmd: dict) -> dict:
    props = {arg["name"]: {"type": "boolean" if arg["type"] == "flag" else "string", "description": _describe_arg(arg)}
             for arg in cmd["args"]}
    props.update(COMMON_SCHEMA)
    return {"type": "function", "function": {
        "name": cmd["name"],
        "description": f"{cmd['description'].strip()} {VALUE_RULES}",
        "parameters": {"type": "object", "properties": props,
                       "required": [arg["name"] for arg in cmd["args"] if arg["mandatory"]]},
    }}


def tool_schemas(config: dict) -> list[dict]:
    return [tool_schema(cmd) for cmd in enabled_commands(config)]


# -----------------------------------------------------------------------------
# Running
# -----------------------------------------------------------------------------
def check_value(label: str, value) -> str:
    """A text value from the model, as it will be substituted. Raises ValueError for anything that could
    add shell syntax, an option or a parent-directory step."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        value = str(value)
    if not isinstance(value, str):
        raise ValueError(f"`{label}` must be a string.")
    if not value:
        return ""
    if len(value) > MAX_VALUE_CHARS:
        raise ValueError(f"`{label}` is longer than {MAX_VALUE_CHARS} characters.")
    if not VALUE_RE.fullmatch(value):
        raise ValueError(f"`{label}` may contain only letters, digits and : . _ - / (no spaces, quotes or other special characters).")
    if value.startswith("-"):
        raise ValueError(f"`{label}` must not start with '-'.")
    if ".." in value.split("/"):
        raise ValueError(f"`{label}` must not contain a '..' path segment.")
    return value


def resolve_args(cmd: dict, args: dict) -> dict:
    """The value of every declared argument for one call: checked model input, else the default."""
    declared = {arg["name"]: arg for arg in cmd["args"]}
    unknown = sorted(str(key) for key in args if key not in declared and key not in COMMON_ARGS)
    if unknown:
        raise ValueError(f"Unknown argument(s): {', '.join(unknown)}. Valid arguments: {', '.join([*declared, *COMMON_ARGS])}.")
    values = {}
    for name, arg in declared.items():
        given = args.get(name)
        if arg["type"] == "flag":
            if given is None:
                if arg["mandatory"]:
                    raise ValueError(f"`{name}` is required (true or false).")
                given = arg["default"]
            elif not isinstance(given, bool):
                raise ValueError(f"`{name}` must be true or false.")
            values[name] = given
        else:
            value = "" if given is None else check_value(name, given)
            if not value:
                if arg["mandatory"]:
                    raise ValueError(f"`{name}` is required.")
                value = arg["default"]
            values[name] = value
    return values


class _Sink:
    """Collects one stream in memory or in a file, dropping what exceeds `limit` bytes."""

    def __init__(self, limit: int, handle=None):
        self.limit = limit
        self.handle = handle
        self.data = bytearray()
        self.size = 0
        self.truncated = False

    def write(self, chunk: bytes) -> None:
        room = self.limit - self.size
        if len(chunk) > room:
            self.truncated = True
            chunk = chunk[:room]
        self.size += len(chunk)
        if self.handle:
            self.handle.write(chunk)
        else:
            self.data.extend(chunk)


def _execute(cmdline: str, cwd: Path, timeout_s: int, stop: threading.Event, sinks: dict) -> tuple[int | None, bool, bool]:
    """Runs `cmdline` with sh, feeding stdout and stderr to `sinks`. Returns (exit code, timed out, stopped);
    the exit code is None when the command was killed for a timeout or a stop."""
    env = {key: value for key, value in os.environ.items() if key != "RADO_API_KEY"}
    deadline = time.monotonic() + timeout_s
    timed_out = stopped = False
    # Its own session, so a timeout or stop can kill the whole pipeline and not only the shell.
    with subprocess.Popen(["/bin/sh", "-c", cmdline], cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True) as proc:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ, "stdout")
                selector.register(proc.stderr, selectors.EVENT_READ, "stderr")
                while selector.get_map():
                    remaining = deadline - time.monotonic()
                    if stop.is_set() or remaining <= 0:
                        stopped, timed_out = stop.is_set(), not stop.is_set()
                        break
                    for key, _ in selector.select(min(remaining, POLL_S)):
                        chunk = os.read(key.fd, 65536)
                        if chunk:
                            sinks[key.data].write(chunk)
                        else:
                            selector.unregister(key.fileobj)
            # Both streams are closed, but the command may still be running.
            while not (timed_out or stopped) and proc.poll() is None:
                if stop.is_set():
                    stopped = True
                elif time.monotonic() >= deadline:
                    timed_out = True
                else:
                    time.sleep(0.02)
        finally:
            # Checked before poll() reaps the shell: until then its pid still names the process group.
            if timed_out or stopped or proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
        proc.wait()
    return (None if timed_out or stopped else proc.returncode), timed_out, stopped


def run(config: dict, name: str, args: dict, *, stop: threading.Event, max_output: int) -> dict:
    """Runs the enabled command `name` for the model and returns
    {command, values, exit_code, timed_out, stopped, timeout_s, max_output, files, stdout, stderr}, where each
    stream is {file, bytes, truncated, text}: `text` is None when the stream went to the workspace file `file`.
    Raises ValueError (JailError for a bad stdout/stderr path) without starting anything if the call is refused."""
    if not config.get("with_commands"):
        raise ValueError(DISABLED)
    cmd = next((c for c in list_commands(config) if c["name"] == name), None)
    if cmd is None:
        raise ValueError(f"Command '{name}' is no longer defined.")
    if not cmd["enabled"]:
        raise ValueError(f"Command '{name}' is disabled.")
    values = resolve_args(cmd, args)
    limit = args.get("max_output")
    if limit is None:
        limit = max_output
    elif isinstance(limit, bool) or not isinstance(limit, int) or limit < 0:
        raise ValueError("`max_output` must be a whole number of characters, 0 or more.")
    ws = config["workspace"]
    targets = {}
    for stream in ("stdout", "stderr"):
        file_name = "" if args.get(stream) is None else check_value(stream, args[stream])
        if file_name:
            targets[stream] = resolve_jailed_path(ws, file_name)
    cmdline = render(parse_template(cmd["definition"]), values)

    file_sinks: dict[Path, _Sink] = {}
    sinks = {}
    started = time.monotonic()
    try:
        for stream in ("stdout", "stderr"):
            path = targets.get(stream)
            if path is None:
                sinks[stream] = _Sink(MAX_INLINE_BYTES)
                continue
            if path not in file_sinks:  # both streams may name one file; they then share it, like 2>&1
                path.parent.mkdir(parents=True, exist_ok=True)
                file_sinks[path] = _Sink(config.get("max_upload_bytes", DEFAULT_MAX_FILE_BYTES), path.open("wb"))
            sinks[stream] = file_sinks[path]
        exit_code, timed_out, stopped = _execute(cmdline, ws, cmd["timeout_s"], stop, sinks)
    except OSError as exc:
        raise ValueError(f"Could not run '{name}': {exc}") from exc
    finally:
        for sink in file_sinks.values():
            sink.handle.close()

    outcome = "stopped" if stopped else f"timed out after {cmd['timeout_s']} s" if timed_out else f"exit {exit_code}"
    _log(config, logging.INFO, f"Command tool {name}: {outcome} in {int((time.monotonic() - started) * 1000)} ms: "
                               f"{cmdline if len(cmdline) <= 500 else cmdline[:500] + '...'!r}")
    result = {"command": cmdline, "values": values, "exit_code": exit_code, "timed_out": timed_out, "stopped": stopped,
              "timeout_s": cmd["timeout_s"], "max_output": limit,
              "files": sorted({rel_posix(ws, path) for path in targets.values()})}
    for stream in ("stdout", "stderr"):
        sink = sinks[stream]
        to_file = stream in targets
        result[stream] = {"file": rel_posix(ws, targets[stream]) if to_file else None, "bytes": sink.size,
                          "truncated": sink.truncated, "text": None if to_file else sink.data.decode("utf-8", "replace")}
    return result


# -----------------------------------------------------------------------------
# HTTP
# -----------------------------------------------------------------------------
def _name_in(path: str, suffix: str = "") -> str | None:
    """The command name in /api/commands/<name><suffix>, or None if the path has another shape."""
    if not path.startswith(PREFIX + "/") or not path.endswith(suffix):
        return None
    name = urllib.parse.unquote(path[len(PREFIX) + 1:len(path) - len(suffix)])
    return name if name and "/" not in name else None


def _refused(handler, config: dict) -> bool:
    if config.get("with_commands"):
        return False
    handler.send_json(403, {"error": DISABLED})
    return True


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    if path != PREFIX:
        return False
    if not _refused(handler, config):
        handler.send_json(200, {"file": str(commands_file(config).resolve()), "commands": list_commands(config)})
    return True


def handle_put(handler, path: str, query_str: str, config: dict) -> bool:
    name = _name_in(path)
    if name is None:
        return False
    if not _refused(handler, config):
        handler.send_json(200, {"ok": True, "command": save_command(config, name, handler.read_json_body())})
    return True


def handle_patch(handler, path: str, query_str: str, config: dict) -> bool:
    name = _name_in(path, "/enabled")
    if name is None:
        return False
    if not _refused(handler, config):
        handler.send_json(200, {"ok": True, "command": set_enabled(config, name, handler.read_json_body().get("enabled"))})
    return True


def handle_delete(handler, path: str, query_str: str, config: dict) -> bool:
    name = _name_in(path)
    if name is None:
        return False
    if not _refused(handler, config):
        delete_command(config, name)
        handler.send_json(200, {"ok": True, "deleted": name})
    return True
