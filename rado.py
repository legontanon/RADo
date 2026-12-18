#!/usr/bin/env python3
"""
rado.py — Modular zero-dependency Python middleman for interfacing to OpenAI API.

Core responsibilities:
  - Serves index.html, styles.css, client_*.js, and sibling static assets
  - Streaming reverse proxy for /v1/* -> llama-server (preserves SSE streaming)
  - Dispatches /api/* routes to autonomous tool modules in tools/

Usage:
  python3 rado.py --port 8080 --llama-url http://127.0.0.1:9931 --workspace ./.rado/workspace
"""

import argparse
import datetime
import http.client
import json
import logging
import logging.handlers
import os
import posixpath
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from tools import files as tool_files
from tools import jail as tool_jail
from tools import web as tool_web
from tools import sysjournal as tool_sysjournal
from tools import context_budget as tool_context_budget
from tools import tasks as tool_tasks
from tools import scheduler as tool_scheduler
from tools import llama as tool_llama
from tools import chats as tool_chats
from tools import memory as tool_memory
from tools import trace as tool_trace
from tools import gdb as tool_gdb
from tools import commands as tool_commands

SCRIPT_DIR = Path(__file__).resolve().parent

CONFIG = {
    "llama_url": "http://127.0.0.1:9931",
    "api_key": "",
    "workspace": (Path.home() / ".rado" / "workspace").resolve(),
    "static_dir": SCRIPT_DIR / "public",
    "allow_private_web": False,
    "max_upload_bytes": 50 * 1024 * 1024,
    "max_web_bytes": 2 * 1024 * 1024,
    "web_timeout": 15,
    "journal_units": ["llama-server"],
    "with_tasks": False,
    "with_gdb": False,
    "with_commands": False,
    "max_tool_output": 16_000,  # default chars of tool output returned inline; larger output goes to outputs/
}

# Register autonomous proxy tool collections here
TOOL_MODULES = [
    tool_files,
    tool_web,
    tool_sysjournal,
    tool_gdb,
    tool_commands,
    tool_tasks,
    tool_scheduler,
    tool_trace,
    tool_llama,
    tool_chats,
    tool_memory,
]


class MiddlemanHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        _log(logging.INFO, f"{self.address_string()} {fmt % args}")

    def log_error(self, fmt, *args):
        _log(logging.ERROR, f"{self.address_string()} {fmt % args}")

    def send_cors_headers(self, *, allow_any: bool = False):
        """Refuse CORS to opaque sandboxed iframes (Origin: null) on /api/* and /v1/*."""
        origin = self.headers.get("Origin", "")
        if allow_any:
            self.send_header("Access-Control-Allow-Origin", "*")
        elif origin and origin != "null":
            try:
                parsed = urllib.parse.urlparse(origin)
                if parsed.hostname in ("127.0.0.1", "localhost", "::1"):
                    self.send_header("Access-Control-Allow-Origin", origin)
                    self.send_header("Vary", "Origin")
            except Exception:
                pass
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Filename")

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def send_json(self, status: int, payload: dict):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length > CONFIG["max_upload_bytes"]:
            raise ValueError(f"Request body exceeds limit ({CONFIG['max_upload_bytes']} bytes).")
        return self.rfile.read(length) if length > 0 else b""

    def read_json_body(self) -> dict:
        raw = self.read_body()
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object.")
        return data

    # -------------------------------------------------------------------------
    # ROUTING
    # -------------------------------------------------------------------------
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path.startswith("/v1/"):
            return self.proxy_llama()
        if path == "/api/info":
            return self.send_json(200, {"ok": True, "yolo": False, "features": {"tasks": bool(CONFIG.get("with_tasks")), "commands": bool(CONFIG.get("with_commands"))}, "max_tool_output": CONFIG["max_tool_output"]})

        try:
            for mod in TOOL_MODULES:
                if hasattr(mod, "handle_get") and mod.handle_get(self, path, parsed.query, CONFIG):
                    return
        except tool_jail.JailError as exc:
            return self.send_json(403, {"error": str(exc)})
        except Exception as exc:
            return self.send_json(400, {"error": str(exc)})

        return self.serve_static(path)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path.startswith("/v1/"):
            return self.proxy_llama()
        return self.dispatch_write("handle_post", path, parsed.query)

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        return self.dispatch_write("handle_put", parsed.path, parsed.query)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        return self.dispatch_write("handle_delete", parsed.path, parsed.query)

    def do_PATCH(self):
        parsed = urllib.parse.urlparse(self.path)
        return self.dispatch_write("handle_patch", parsed.path, parsed.query)

    def dispatch_write(self, hook: str, path: str, query: str):
        """Routes a state-changing request to the first tool module whose `hook` handles the path."""
        # Custom header forces a CORS preflight, which cross-origin pages can't pass.
        # Blocks simple-request CSRF against the /api write endpoints.
        if path.startswith("/api/") and self.headers.get("X-RADo-Client") != "1":
            return self.send_json(403, {"error": "Missing X-RADo-Client header."})

        try:
            for mod in TOOL_MODULES:
                if hasattr(mod, hook) and getattr(mod, hook)(self, path, query, CONFIG):
                    return
            return self.send_json(404, {"error": f"Unknown endpoint: {path}"})
        except tool_jail.JailError as exc:
            return self.send_json(403, {"error": str(exc)})
        except FileNotFoundError as exc:
            return self.send_json(404, {"error": str(exc)})
        except (ValueError, json.JSONDecodeError) as exc:
            return self.send_json(400, {"error": str(exc)})
        except Exception as exc:
            return self.send_json(500, {"error": f"Internal error: {exc}"})

    # -------------------------------------------------------------------------
    # STREAMING REVERSE PROXY TO LLAMA-SERVER (/v1/*)
    # -------------------------------------------------------------------------
    def apply_context_budget(self, body: bytes) -> bytes:
        """Prune an outgoing chat payload to the token budget; pass through if it fits or is not chat JSON."""
        if tool_context_budget.context_size(CONFIG) is None:
            return body
        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return body
        if not isinstance(payload, dict) or not isinstance(payload.get("messages"), list):
            return body
        reply = payload.get("max_tokens") or payload.get("max_completion_tokens")
        reply = reply if isinstance(reply, int) and not isinstance(reply, bool) else 0
        pruned = tool_context_budget.fit_messages(payload["messages"], CONFIG, payload.get("tools"), reply, use_cached=False)
        if pruned is payload["messages"]:
            return body
        payload["messages"] = pruned
        return json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def trace_tool_definitions(self, body: bytes) -> None:
        """Log the tool definitions in the final payload forwarded to llama-server (--trace-tools)."""
        try:
            tools = json.loads(body.decode("utf-8")).get("tools")
        except (UnicodeDecodeError, json.JSONDecodeError, AttributeError):
            return
        tool_chats.log_tool_definitions(tools, lambda msg: _log(logging.INFO, msg))

    def proxy_llama(self):
        upstream = urllib.parse.urlparse(CONFIG["llama_url"])
        conn_cls = http.client.HTTPSConnection if upstream.scheme == "https" else http.client.HTTPConnection
        port = upstream.port or (443 if upstream.scheme == "https" else 80)

        body = self.read_body() if self.command in ("POST", "PUT", "PATCH") else None
        if body and self.command == "POST" and urllib.parse.urlparse(self.path).path == "/v1/chat/completions":
            body = self.apply_context_budget(body)
            if tool_trace.is_on(CONFIG, "tools"):
                self.trace_tool_definitions(body)
        fwd_headers = {}
        for k, v in self.headers.items():
            if k.lower() in ("host", "connection", "content-length", "transfer-encoding", "accept-encoding"):
                continue
            fwd_headers[k] = v
        if CONFIG["api_key"]:
            fwd_headers["Authorization"] = f"Bearer {CONFIG['api_key']}"
        if body is not None:
            fwd_headers["Content-Length"] = str(len(body))

        conn = conn_cls(upstream.hostname, port, timeout=600)
        try:
            conn.request(self.command, self.path, body=body, headers=fwd_headers)
            resp = conn.getresponse()

            self.send_response(resp.status, resp.reason)
            self.send_cors_headers()
            ctype = resp.getheader("Content-Type", "application/json")
            is_sse = "text/event-stream" in ctype.lower()

            for k, v in resp.getheaders():
                lk = k.lower()
                if lk in ("transfer-encoding", "connection", "keep-alive"):
                    continue
                if is_sse and lk == "content-length":
                    continue
                self.send_header(k, v)
            if is_sse:
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
            self.end_headers()

            if is_sse:
                while True:
                    chunk = resp.read1(4096) if hasattr(resp, "read1") else resp.read(512)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
                self.close_connection = True
            else:
                while True:
                    chunk = resp.read(16384)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as exc:
            try:
                self.send_json(502, {"error": f"Failed reaching llama-server ({CONFIG['llama_url']}): {exc}"})
            except Exception:
                pass
        finally:
            conn.close()

    # -------------------------------------------------------------------------
    # STATIC ASSET SERVING (index.html, styles.css, client_*.js, sibling libs)
    # -------------------------------------------------------------------------
    def serve_static(self, url_path: str):
        clean = posixpath.normpath(urllib.parse.unquote(url_path)).lstrip("/")
        if not clean or clean == ".":
            clean = "index.html"
        if ".." in clean.split("/"):
            return self.send_json(403, {"error": "Forbidden"})

        static_root = CONFIG["static_dir"].resolve()
        target = (static_root / clean).resolve()
        try:
            target.relative_to(static_root)
        except ValueError:
            return self.send_json(403, {"error": "Forbidden"})

        # Never serve Python source files or workspace contents via static handler
        if target.suffix == ".py" or any(part.startswith(".") for part in target.relative_to(static_root).parts):
            return self.send_json(403, {"error": "Forbidden"})
        if not target.exists() or not target.is_file():
            return self.send_json(404, {"error": f"Not found: /{clean} (looked in {static_root})"})

        data = target.read_bytes()
        self.send_response(200)
        self.send_cors_headers(allow_any=True)
        self.send_header("Content-Type", tool_files.guess_mime(target.name))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


BANNER_LEVEL = 25  # Between INFO and WARNING; sent to syslog as 'notice', which `journalctl -p notice` shows.
logging.addLevelName(BANNER_LEVEL, "BANNER")
SYSLOG_LOGGER = logging.getLogger("rado")
SYSLOG_LOGGER.propagate = False
SYSLOG_LOGGER.setLevel(logging.INFO)
_syslog_enabled = False


class _RadoSysLogHandler(logging.handlers.SysLogHandler):
    PRIORITIES = {"BANNER": "notice", "INFO": "info", "WARNING": "warning", "ERROR": "err"}

    def mapPriority(self, levelName: str) -> str:
        return self.PRIORITIES.get(levelName, "info")


def setup_syslog(address: str = "/dev/log") -> bool:
    """Send RADo logs to journald through syslog. Returns False if the socket is absent (macOS, containers)."""
    global _syslog_enabled
    if not Path(address).exists():
        return False
    handler = _RadoSysLogHandler(address=address, facility=logging.handlers.SysLogHandler.LOG_USER)
    handler.setFormatter(logging.Formatter("RADo: %(message)s"))
    SYSLOG_LOGGER.addHandler(handler)
    _syslog_enabled = True
    return True


def _log(level: int, msg: str) -> None:
    if _syslog_enabled:
        SYSLOG_LOGGER.log(level, msg)
        return
    ts = datetime.datetime.now().strftime("%H:%M:%S")
    sys.stderr.write(f"[{ts}] {msg}\n")


def main():
    parser = argparse.ArgumentParser(description="RADo Local RAD Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8080, help="Bind port (default: 8080)")
    parser.add_argument("--llama-url", default="http://127.0.0.1:9931", help="Upstream llama-server URL")
    parser.add_argument("--workspace", default=str(Path.home() / ".rado" / "workspace"), help="Jailed workspace directory")
    parser.add_argument("--static-dir", default=str(SCRIPT_DIR / "public"), help="Directory containing index.html and static assets")
    parser.add_argument("--allow-private-web", action="store_true", help="Allow web_fetch to access local/private IPs")
    parser.add_argument("--journal-units", default="llama-server", help="Comma-separated systemd user units readable via /api/journal (default: llama-server)")
    parser.add_argument("--with-tasks", action="store_true", help="Enable /api/tasks (server-side Python task sandbox). Off by default.")
    parser.add_argument("--with-gdb", action="store_true", help="Enable read-only GDB core analysis of files on the server host. Off by default.")
    parser.add_argument("--with-commands", action="store_true", help=f"Enable user-defined shell command tools: commands defined in the settings tab or in {tool_commands.FILE_NAME} in the working directory run on the server host with sh. Off by default.")
    parser.add_argument("--max-tool-output", type=int, default=16_000, help="Default max chars of execute_js/run_python_task output returned to the LLM; larger output is saved to outputs/ and only its filename and counts are returned. Adjustable in the UI. 0 = always save to a file (default: 16000)")
    parser.add_argument("--chats-dir", default=None, help="Directory for server-side chat sessions, one JSON file each (default: a 'chats' directory next to --workspace, outside the file jail)")
    parser.add_argument("--memory-dir", default=None, help="Directory for LLM memory: memory.json and memory_audit.jsonl (default: the directory containing --workspace, i.e. ~/.rado, outside the file jail)")
    parser.add_argument("--trace-tools", action="store_true", help="Log every tool name, description and parameter description in each /v1/chat/completions payload forwarded to llama-server (noisy; for debugging)")
    parser.add_argument("--trace-tool-args", action="store_true", help="Log the raw tool-call arguments exactly as received from llama-server, before parsing (for debugging lost or altered characters such as trailing newlines)")
    args = parser.parse_args()

    ws = Path(args.workspace).resolve()
    ws.mkdir(parents=True, exist_ok=True)

    CONFIG["llama_url"] = args.llama_url.rstrip("/")
    CONFIG["api_key"] = os.environ.get("RADO_API_KEY", "")
    CONFIG["workspace"] = ws
    CONFIG["static_dir"] = Path(args.static_dir).resolve()
    CONFIG["allow_private_web"] = args.allow_private_web
    CONFIG["journal_units"] = [u.strip() for u in args.journal_units.split(",") if u.strip()]
    CONFIG["max_tool_output"] = max(0, args.max_tool_output)
    CONFIG["with_tasks"] = args.with_tasks
    CONFIG["with_gdb"] = args.with_gdb
    CONFIG["with_commands"] = args.with_commands
    CONFIG["commands_file"] = Path.cwd() / tool_commands.FILE_NAME
    if args.with_commands and CONFIG["commands_file"].resolve().is_relative_to(ws):
        # The model's file tools could otherwise define commands for itself.
        parser.error(f"--with-commands: {CONFIG['commands_file']} would be inside the workspace, which the model can write to. "
                     "Start RADo from a directory outside the workspace.")
    tool_trace.init(CONFIG, [n for n, on in (("tools", args.trace_tools), ("tool-args", args.trace_tool_args)) if on])
    CONFIG["chats_dir"] = Path(args.chats_dir).resolve() if args.chats_dir else ws.parent / "chats"
    CONFIG["memory_dir"] = Path(args.memory_dir).resolve() if args.memory_dir else ws.parent
    CONFIG["log"] = _log
    tool_chats.start(CONFIG)
    tool_scheduler.start(CONFIG)

    server = ThreadingHTTPServer((args.host, args.port), MiddlemanHandler)
    banner = [
        f"RADo running at http://{args.host}:{args.port}/",
        f"  Static dir : {CONFIG['static_dir']}",
        f"  Workspace  : {CONFIG['workspace']} (jailed)",
        f"  llama-srv  : {CONFIG['llama_url']}",
        f"  Journal    : {', '.join(CONFIG['journal_units'])}",
        f"  Tool output: {CONFIG['max_tool_output']} chars inline, larger saved to outputs/",
        "  Chat cap   : llama-server's n_ctx per slot, read from /props",
        f"  Tasks      : {'enabled' if CONFIG['with_tasks'] else 'disabled (--with-tasks to enable)'}",
        f"  GDB        : {'enabled' if CONFIG['with_gdb'] else 'disabled (--with-gdb to enable)'}",
        f"  Commands   : {tool_commands.describe(CONFIG)}",
        f"  Chats      : {tool_chats.describe()}",
        f"  Memory     : {CONFIG['memory_dir'] / tool_memory.STATE_FILE}",
        f"  Scheduler  : {tool_scheduler.describe()}",
        f"  Modules    : {', '.join(m.__name__ for m in TOOL_MODULES)}",
    ]
    syslog_on = setup_syslog()
    for line in banner:
        print(line)
        if syslog_on:
            SYSLOG_LOGGER.log(BANNER_LEVEL, line)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down middleman.")
        server.server_close()


if __name__ == "__main__":
    main()
