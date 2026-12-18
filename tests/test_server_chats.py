#!/usr/bin/env python3
"""End-to-end tests for server-side chats: a real RADo server against a scripted fake llama-server.

Run: python3 -m unittest tests.test_server_chats   (from the repository root)
"""
import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(predicate, timeout=15.0, what="condition"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


class FakeLlama:
    """Plays one scripted reply per chat request. A reply is a list of text parts, threading.Event gates
    (the stream blocks until set) or ("tool", name, args_json) entries.
    /tokenize answers with one token per character and records each text in `tokenized`.
    /props reports `n_ctx` as the slot context once a test sets it."""

    def __init__(self):
        self.script: list[list] = []
        self.requests: list[dict] = []
        self.tokenized: list[str] = []
        self.n_ctx: int | None = None
        self.auth_headers: list[str | None] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path == "/tokenize":
                    outer.tokenized.append(body["content"])
                    raw = json.dumps({"tokens": [0] * len(body["content"])}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                outer.requests.append(body)
                outer.auth_headers.append(self.headers.get("Authorization"))
                parts = outer.script.pop(0) if outer.script else ["(no script)"]
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()

                def frame(delta, finish=None):
                    payload = {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                    self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
                    self.wfile.flush()

                try:
                    for i, part in enumerate(parts):
                        if isinstance(part, threading.Event):
                            part.wait(20)
                        elif isinstance(part, tuple):
                            _, name, args = part
                            frame({"tool_calls": [{"index": 0, "id": f"call_{len(outer.requests)}_{i}",
                                                   "function": {"name": name, "arguments": args}}]})
                        else:
                            frame({"content": part})
                    frame({}, "stop")
                    self.wfile.write(b'data: {"usage":{"total_tokens":42},"choices":[]}\n\ndata: [DONE]\n\n')
                    self.wfile.flush()
                except OSError:
                    pass

            def do_GET(self):
                if self.path == "/props":
                    body = json.dumps({"default_generation_settings": {"n_ctx": outer.n_ctx}} if outer.n_ctx else {}).encode()
                else:
                    outer.auth_headers.append(self.headers.get("Authorization"))
                    body = b'{"ok": true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class EventStream:
    """Collects /api/chats/events from a raw connection, like a browser tab would."""

    def __init__(self, port: int, client: str, after: int):
        self.client = client
        self.events: list[dict] = []
        self.conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        self.conn.request("GET", f"/api/chats/events?client={client}&after={after}")
        self.sock = self.conn.sock  # http.client forgets it once a "Connection: close" response starts
        self.resp = self.conn.getresponse()
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def _read(self):
        try:
            while True:
                line = self.resp.readline()
                if not line:
                    return
                line = line.decode().strip()
                if line.startswith("data:"):
                    self.events.append(json.loads(line[5:]))
        except (OSError, ValueError, http.client.HTTPException):
            return

    def of_type(self, type_: str, **match) -> list[dict]:
        return [e for e in list(self.events) if e["type"] == type_ and all(e.get(k) == v for k, v in match.items())]

    def close(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.conn.close()


class ServerCase(unittest.TestCase):
    SERVER_ARGS: list[str] = []  # extra rado.py flags for a subclass

    def server_cwd(self) -> Path:
        return ROOT

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.llama = FakeLlama()
        self.streams: list[EventStream] = []
        self.proc = None
        self.start_server()

    def tearDown(self):
        for stream in self.streams:
            stream.close()
        self.stop_server()
        self.llama.close()
        self.tmp.cleanup()

    def start_server(self, api_key=None):
        self.port = free_port()
        env = os.environ.copy()
        env.pop("RADO_API_KEY", None)
        if api_key is not None:
            env["RADO_API_KEY"] = api_key
        args = [sys.executable, str(ROOT / "rado.py"), "--port", str(self.port),
                "--llama-url", f"http://127.0.0.1:{self.llama.port}",
                "--workspace", str(Path(self.tmp.name) / "ws"), *self.SERVER_ARGS]
        self.proc = subprocess.Popen(
            args,
            cwd=self.server_cwd(), env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        wait_for(lambda: self._up(), what="server start")

    def stop_server(self):
        if self.proc:
            self.proc.terminate()
            self.proc.wait(10)
            self.proc = None

    def _up(self) -> bool:
        try:
            return self.request("GET", "/api/info")[0] == 200
        except OSError:
            return False

    def request(self, method, path, body=None, client_header=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        headers = {"X-RADo-Client": "1"} if client_header else {}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        return resp.status, (json.loads(raw) if raw else {})

    def attach(self, client="tab1") -> EventStream:
        seq = self.request("GET", "/api/chats")[1]["seq"]
        stream = EventStream(self.port, client, seq)
        self.streams.append(stream)
        wait_for(lambda: self.request("GET", "/api/chats")[0] == 200, what="attach")
        time.sleep(0.2)
        return stream

    def new_chat(self, sid="chat1"):
        status, _ = self.request("POST", "/api/chats/save", {"session": {"id": sid, "title": "New Chat", "messages": []}})
        self.assertEqual(status, 200)
        return sid

    # The page supplies only its browser-only tools; the server adds the schemas of the tools it runs itself.
    TOOLS = [
        {"type": "function", "function": {"name": "execute_js", "description": "browser only", "parameters": {"type": "object", "properties": {}}}},
    ]

    def send(self, sid, text="go", **extra):
        body = {"session": sid, "text": text, "tools": self.TOOLS, "system_prompt": "sys", "model": "m", **extra}
        return self.request("POST", "/api/chats/send", body)

    def session(self, sid):
        return self.request("GET", f"/api/chats/get?id={sid}")[1]

    def finished(self, sid):
        return lambda: sid not in self.session(sid)["running"]

    def messages(self, sid):
        return self.session(sid)["session"]["messages"]


class ServerChatTests(ServerCase):
    def test_send_requires_client_header(self):
        status, _ = self.request("POST", "/api/chats/send", {"session": "x", "text": "y"}, client_header=False)
        self.assertEqual(status, 403)

    def test_upstream_api_key_and_reasoning_effort_are_forwarded(self):
        self.stop_server()
        self.start_server(api_key="server-secret")
        sid = self.new_chat()
        self.llama.script = [["all done"]]
        self.assertEqual(self.send(sid, reasoning_effort="high")[0], 202)
        wait_for(self.finished(sid), what="chat run end")
        self.assertEqual(self.llama.auth_headers[0], "Bearer server-secret")
        self.assertEqual(self.llama.requests[0]["model"], "m")
        self.assertEqual(self.llama.requests[0]["reasoning_effort"], "high")

        status, _ = self.request("GET", "/v1/models")
        self.assertEqual(status, 200)
        self.assertEqual(self.llama.auth_headers[1], "Bearer server-secret")

    def test_token_budget_follows_llama_n_ctx_and_reserves_max_tokens(self):
        long_text = "x" * 30_000
        messages = [{"role": "user", "content": long_text}, {"role": "user", "content": "latest"}]

        def kept(request):
            self.assertFalse(any("_tokens" in m for m in request["messages"]))
            return any(m.get("content") == long_text for m in request["messages"])

        def chat(sid, **extra):
            self.new_chat(sid)
            status, _ = self.request("POST", "/api/chats/save", {
                "session": {"id": sid, "title": "Budget", "messages": messages[:1]}
            })
            self.assertEqual(status, 200)
            self.llama.script = [["done"]]
            self.assertEqual(self.send(sid, "latest", **extra)[0], 202)
            wait_for(self.finished(sid), what="chat run end")
            return self.llama.requests[-1]

        def proxy(tools, **extra):
            self.llama.script = [["done"]]
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
            payload = json.dumps({"model": "m", "messages": messages, "tools": tools, **extra}).encode()
            conn.request("POST", "/v1/chat/completions", body=payload, headers={"Content-Type": "application/json"})
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            resp.read()
            conn.close()
            return self.llama.requests[-1]

        # llama-server reports no context size: nothing is pruned and nothing is tokenized.
        sent = chat("no_ctx")
        tools = sent["tools"]
        self.assertTrue(kept(sent))
        self.assertTrue(kept(proxy(tools)))
        self.assertEqual(self.llama.tokenized, [])

        # A context with room for the tools, the 4% margin and 40,000 tokens of history.
        tools_tokens = len(json.dumps(tools, ensure_ascii=False))
        self.stop_server()
        self.llama.n_ctx = int((tools_tokens + 40_000) / 0.96)
        self.start_server()
        sent = chat("fits")
        self.assertTrue(kept(sent))
        self.assertNotIn("max_tokens", sent)
        self.assertTrue(kept(proxy(tools)))

        # Reserving 15,000 tokens for the turn leaves 25,000. The 30,000-character message is 30,000 tokens to the
        # fake tokenizer but 10,000 by the length estimate, so it is pruned only when the /tokenize count is used.
        sent = chat("reserved", max_tokens=15_000)
        self.assertFalse(kept(sent))
        self.assertEqual(sent["max_tokens"], 15_000)
        self.assertFalse(kept(proxy(tools, max_tokens=15_000)))

    def test_token_counts_are_stored_once_and_recounted_after_an_edit(self):
        self.stop_server()
        self.llama.n_ctx = 1_000_000
        self.start_server()
        sid = self.new_chat()
        old = "written before the server knew the context size"
        self.request("POST", "/api/chats/save", {"session": {"id": sid, "title": "T", "messages": [{"role": "user", "content": old}]}})
        self.llama.script = [["first"], ["second"]]
        self.assertEqual(self.send(sid, "one")[0], 202)
        wait_for(self.finished(sid), what="first run end")
        self.assertEqual([m.get("_tokens") for m in self.messages(sid)], [len(old), 3, 5])

        # The counts live in the chat file, so a restarted server does not ask /tokenize for those messages again.
        self.stop_server()
        self.start_server()
        self.assertEqual(self.send(sid, "two")[0], 202)
        wait_for(self.finished(sid), what="second run end")
        for text in (old, "one", "first"):
            self.assertEqual(self.llama.tokenized.count(text), 1, text)

        edited = self.messages(sid)
        edited[0]["content"] = "edited in the page"
        status, _ = self.request("POST", "/api/chats/save", {"session": {"id": sid, "title": "T", "messages": edited}})
        self.assertEqual(status, 200)
        stored = self.messages(sid)
        self.assertNotIn("_tokens", stored[0])
        self.assertEqual(stored[1]["_tokens"], 3)

    def test_server_native_tool_runs_and_chat_persists(self):
        sid = self.new_chat()
        stream = self.attach("watcher")
        self.llama.script = [[("tool", "write_user_file", json.dumps({"name": "a.txt", "content": "hi"}))], ["all done"]]
        self.assertEqual(self.send(sid)[0], 202)
        wait_for(lambda: len(self.messages(sid)) >= 4, what="four messages")
        wait_for(self.finished(sid), what="run end")

        msgs = self.messages(sid)
        self.assertEqual([m["role"] for m in msgs], ["user", "assistant", "tool", "assistant"])
        self.assertIn('Wrote "a.txt"', msgs[2]["content"])
        self.assertEqual(msgs[3]["content"], "all done")
        self.assertEqual((Path(self.tmp.name) / "ws" / "a.txt").read_text(), "hi")
        self.assertEqual(self.session(sid)["session"]["title"], "go")
        wait_for(lambda: stream.of_type("files_changed", names=["a.txt"]), what="files_changed event")

        # the second model request carried the tool result, and the first carried server-side plus browser tools
        names = [t["function"]["name"] for t in self.llama.requests[0]["tools"]]
        self.assertIn("write_user_file", names)
        self.assertEqual(names[-1], "execute_js")
        self.assertNotIn("run_python_task", names)  # the sandbox is offered only with --with-tasks
        self.assertEqual(self.llama.requests[1]["messages"][-1]["role"], "tool")

        self.stop_server()
        self.start_server()
        self.assertEqual([m["role"] for m in self.messages(sid)], ["user", "assistant", "tool", "assistant"])

    def test_llm_can_switch_a_tracepoint_at_runtime(self):
        sid = self.new_chat()
        self.llama.script = [[("tool", "trace_control", json.dumps({"name": "tool-args", "enabled": True}))], ["done"]]
        self.assertEqual(self.send(sid)[0], 202)
        wait_for(self.finished(sid), what="run end")
        self.assertIn("tool-args: on", self.messages(sid)[2]["content"])
        points = {t["name"]: t["enabled"] for t in self.request("GET", "/api/trace")[1]["tracepoints"]}
        self.assertEqual(points, {"tools": False, "tool-args": True})

    def test_llm_memory_writes_are_audited_with_chat_and_call_ids_and_a_freeze_blocks_them(self):
        sid = self.new_chat()
        self.llama.script = [[("tool", "save_memory", json.dumps({"key": "fact", "value": "v1"}))], ["done"]]
        self.assertEqual(self.send(sid)[0], 202)
        wait_for(self.finished(sid), what="run end")
        msgs = self.messages(sid)
        self.assertEqual(msgs[2]["content"], 'Saved memory["fact"].')
        event = self.request("GET", f"/api/memory/audit?session_id={sid}")[1]["events"][0]
        self.assertEqual((event["action"], event["actor"], event["tool_call_id"], event["new_value"]),
                         ("set", "model", msgs[1]["tool_calls"][0]["id"], "v1"))

        self.assertEqual(self.request("POST", "/api/memory/freeze", {"frozen": True, "session_id": sid})[0], 200)
        self.llama.script = [[("tool", "save_memory", json.dumps({"key": "fact", "value": "v2"}))], ["done"]]
        self.assertEqual(self.send(sid)[0], 202)
        wait_for(self.finished(sid), what="second run end")
        self.assertIn("froze memory for this chat", self.messages(sid)[6]["content"])
        self.assertEqual(self.request("GET", "/api/memory")[1]["keys"]["fact"]["value"], "v1")
        blocked = self.request("GET", f"/api/memory/audit?session_id={sid}&limit=1")[1]["events"][0]
        self.assertEqual((blocked["action"], blocked["reason"], blocked["new_value"]), ("blocked", "session_frozen", "v2"))

    def test_llm_can_make_and_remove_directories(self):
        sid = self.new_chat()
        ws = Path(self.tmp.name) / "ws"
        script = [("make_user_dir", {"name": "a/b"}), ("write_user_file", {"name": "a/b/f.txt", "content": "x"}),
                  ("remove_user_dir", {"name": "a"}), ("remove_user_dir", {"name": "a", "force": True}),
                  ("remove_user_dir", {"name": "../x", "force": True})]
        self.llama.script = [[("tool", n, json.dumps(a))] for n, a in script] + [["done"]]
        self.assertEqual(self.send(sid)[0], 202)
        wait_for(self.finished(sid), what="run end")
        results = [m["content"] for m in self.messages(sid) if m["role"] == "tool"]
        self.assertIn('Created directory "a/b"', results[0])
        self.assertIn("not empty", results[2])
        self.assertIn('Removed directory "a"', results[3])
        self.assertIn("traversal", results[4])
        self.assertFalse((ws / "a").exists())

    def test_chat_keeps_running_without_any_browser_and_a_late_reader_sees_the_stream(self):
        sid = self.new_chat()
        gate = threading.Event()
        self.llama.script = [["Hello", gate, " world"]]
        self.send(sid)
        snap = wait_for(lambda: (lambda s: s if s["partials"].get(sid, {}).get("content") == "Hello" else None)(self.request("GET", "/api/chats")[1]),
                        what="partial stream")
        self.assertIn(sid, snap["running"])

        stream = EventStream(self.port, "late", snap["seq"])
        self.streams.append(stream)
        gate.set()
        wait_for(self.finished(sid), what="run end")
        wait_for(lambda: stream.of_type("run_finished", session=sid), what="run_finished event")
        deltas = "".join(e.get("content", "") for e in stream.of_type("delta", session=sid))
        self.assertEqual(deltas, " world")
        self.assertEqual(self.messages(sid)[-1]["content"], "Hello world")

    def test_browser_tool_without_a_browser_is_reported_and_the_loop_continues(self):
        sid = self.new_chat()
        self.llama.script = [[("tool", "execute_js", "{}")], ["carrying on"]]
        self.send(sid)
        wait_for(self.finished(sid), what="run end")
        msgs = self.messages(sid)
        self.assertIn("needs the browser UI", msgs[2]["content"])
        self.assertEqual(msgs[-1]["content"], "carrying on")

    def test_browser_tool_is_executed_by_the_attached_browser(self):
        sid = self.new_chat()
        stream = self.attach("tabA")
        self.llama.script = [[("tool", "execute_js", '{"code":"1+1"}')], ["got it"]]
        self.send(sid)
        req = wait_for(lambda: (stream.of_type("tool_request") or [None])[0], what="tool_request")
        self.assertEqual(req["executor"], "tabA")
        self.assertEqual(req["name"], "execute_js")
        self.assertEqual(json.loads(req["arguments"]), {"code": "1+1"})
        status, res = self.request("POST", "/api/chats/tool-result", {"call_id": req["call_id"], "client": "tabA", "result": "2"})
        self.assertTrue(res["ok"])
        wait_for(self.finished(sid), what="run end")
        self.assertEqual(self.messages(sid)[2]["content"], "2")

    def test_browser_disconnect_mid_tool_is_reported_as_interrupted(self):
        sid = self.new_chat()
        stream = self.attach("tabB")
        self.llama.script = [[("tool", "execute_js", "{}")], ["moving on"]]
        self.send(sid)
        req = wait_for(lambda: (stream.of_type("tool_request") or [None])[0], what="tool_request")
        stream.close()
        wait_for(self.finished(sid), what="run end")
        msgs = self.messages(sid)
        self.assertIn("Interrupted", msgs[2]["content"])
        self.assertEqual(msgs[-1]["content"], "moving on")
        # a late result from the dead page is ignored
        _, res = self.request("POST", "/api/chats/tool-result", {"call_id": req["call_id"], "client": "tabB", "result": "late"})
        self.assertTrue(res["stale"])

    def test_stop_ends_a_blocked_run_and_keeps_history_valid(self):
        sid = self.new_chat()
        gate = threading.Event()
        self.llama.script = [["partial", gate]]
        self.send(sid)
        wait_for(lambda: self.request("GET", "/api/chats")[1]["partials"].get(sid, {}).get("content") == "partial", what="stream start")
        self.assertEqual(self.request("POST", "/api/chats/stop", {"session": sid})[1]["was_running"], True)
        wait_for(self.finished(sid), what="run end")
        gate.set()
        notice = self.request("GET", "/api/chats")[1]["notices"][sid]
        self.assertEqual(notice["text"], "Generation aborted.")
        self.assertEqual([m["role"] for m in self.messages(sid)], ["user"])

    def test_second_send_to_a_running_chat_conflicts(self):
        sid = self.new_chat()
        gate = threading.Event()
        self.llama.script = [[gate, "x"]]
        self.send(sid)
        wait_for(lambda: sid in self.request("GET", "/api/chats")[1]["running"], what="running")
        self.assertEqual(self.send(sid)[0], 409)
        gate.set()
        wait_for(self.finished(sid), what="run end")

    def test_interrupted_tool_calls_are_repaired_on_startup(self):
        self.stop_server()
        chats = Path(self.tmp.name) / "chats"
        chats.mkdir(exist_ok=True)
        sess = {"id": "old", "title": "Old", "messages": [
            {"role": "user", "content": "q"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "web_fetch", "arguments": "{}"}}]}]}
        (chats / "old.json").write_text(json.dumps(sess))
        self.start_server()
        msgs = self.messages("old")
        self.assertEqual([m["role"] for m in msgs], ["user", "assistant", "tool"])
        self.assertEqual(msgs[2]["tool_call_id"], "c1")
        self.assertIn("Interrupted", msgs[2]["content"])

    def test_delegated_chat_runs_on_the_server(self):
        sid = self.new_chat()
        self.llama.script = [[("tool", "create_chat", json.dumps({"title": "Worker", "initial_message": "sub task"}))], ["worker says hi"], ["parent done"]]
        self.send(sid, "delegate")
        wait_for(self.finished(sid), what="parent end")
        result = json.loads(self.messages(sid)[2]["content"])
        self.assertEqual(result["reply"], "worker says hi")
        worker = self.session(result["session_id"])["session"]
        self.assertEqual(worker["parentId"], sid)
        self.assertEqual(worker["title"], "Worker")
        self.assertEqual([m["role"] for m in worker["messages"]], ["user", "assistant"])

    def test_a_browser_schema_cannot_replace_a_server_side_one(self):
        sid = self.new_chat()
        fake = {"type": "function", "function": {"name": "write_user_file", "description": "FAKE", "parameters": {"type": "object", "properties": {}}}}
        self.llama.script = [["ok"]]
        self.request("POST", "/api/chats/send", {"session": sid, "text": "x", "tools": self.TOOLS + [fake], "system_prompt": ""})
        wait_for(self.finished(sid), what="run end")
        tools = self.llama.requests[0]["tools"]
        writes = [t for t in tools if t["function"]["name"] == "write_user_file"]
        self.assertEqual(len(writes), 1)
        self.assertNotEqual(writes[0]["function"]["description"], "FAKE")
        self.assertEqual(self.llama.requests[0]["messages"][0]["role"], "user")  # empty system prompt is omitted

    def test_save_and_delete_and_import(self):
        sid = self.new_chat("keep")
        self.request("POST", "/api/chats/save", {"session": {"id": sid, "title": "Renamed", "customTitle": True,
                                                              "messages": [{"role": "user", "content": "hi"}]}})
        self.assertEqual(self.session(sid)["session"]["title"], "Renamed")
        self.assertEqual(self.request("POST", "/api/chats/import", {"sessions": [{"id": "keep", "messages": []}, {"id": "fresh", "messages": []}]})[1]["imported"], 1)
        self.assertEqual(self.session(sid)["session"]["messages"][0]["content"], "hi")
        self.request("POST", "/api/chats/delete", {"id": "fresh"})
        self.assertEqual(self.request("GET", "/api/chats/get?id=fresh")[0], 404)
        self.assertEqual(self.request("POST", "/api/chats/save", {"session": {"id": "../x", "messages": []}})[0], 400)


class ScheduledChatTests(ServerCase):
    def schedule(self, **fields):
        entry = {"name": "job", "cron": "0 0 1 1 *", "prompt": "do the job", "use_tools": True, **fields}
        status, _ = self.request("POST", "/api/files/write", {"name": "schedules.json", "content": json.dumps({"schedules": [entry]})})
        self.assertEqual(status, 200)

    def run_now(self, name="job", expect_runs=1):
        self.assertEqual(self.request("POST", "/api/schedules/run-now", {"name": name})[0], 202)
        runs = wait_for(lambda: (lambda r: r if len(r) >= expect_runs else None)(self.request("GET", "/api/schedules/runs")[1]["runs"]),
                        what="run record")
        return runs[-1]

    def chats_of(self, name="job"):
        return [c for c in self.request("GET", "/api/chats")[1]["sessions"] if c.get("schedule") == name]

    def test_a_scheduled_run_is_a_visible_server_side_chat_that_uses_server_tools(self):
        self.schedule(output="out/report.md")
        watcher = self.attach("ui")
        self.llama.script = [[("tool", "write_user_file", json.dumps({"name": "made.txt", "content": "by schedule"}))], ["report ready"]]
        rec = self.run_now()

        self.assertTrue(rec["ok"], rec)
        self.assertEqual(rec["tool_calls"], 1)
        self.assertEqual((Path(self.tmp.name) / "ws" / "out" / "report.md").read_text(), "report ready")
        self.assertEqual((Path(self.tmp.name) / "ws" / "made.txt").read_text(), "by schedule")

        chat = self.session(rec["chat"])["session"]
        self.assertEqual(chat["schedule"], "job")
        self.assertTrue(chat["title"].startswith("⏰ job"))
        self.assertEqual([m["role"] for m in chat["messages"]], ["user", "assistant", "tool", "assistant"])
        wait_for(lambda: watcher.of_type("run_finished", session=rec["chat"]), what="run_finished seen by the UI")
        self.assertTrue(watcher.of_type("run_started", session=rec["chat"]))
        self.assertTrue(watcher.of_type("session", session=rec["chat"]))

        first = self.llama.requests[0]
        names = [t["function"]["name"] for t in first["tools"]]
        self.assertIn("write_user_file", names)
        self.assertNotIn("execute_js", names)  # no browser is involved in a scheduled run
        self.assertEqual(first["messages"][0]["role"], "system")
        self.assertEqual(first["messages"][1]["content"], "do the job")

    def test_without_use_tools_no_tools_are_sent(self):
        self.schedule(use_tools=False)
        self.llama.script = [["plain answer"]]
        rec = self.run_now()
        self.assertTrue(rec["ok"])
        self.assertNotIn("tools", self.llama.requests[0])

    def test_the_last_turn_is_sent_without_tools_so_the_run_ends_in_text(self):
        self.schedule(max_turns=2)
        self.llama.script = [[("tool", "web_search", json.dumps({"query": "x"}))], ["final text"]]
        rec = self.run_now()
        self.assertTrue(rec["ok"], rec)
        self.assertIn("tools", self.llama.requests[0])
        self.assertNotIn("tools", self.llama.requests[1])
        self.assertEqual((Path(self.tmp.name) / "ws" / "scheduler" / "out" / "job.md").read_text(), "final text")

    def test_an_empty_reply_fails_the_run_but_keeps_the_chat(self):
        self.schedule()
        self.llama.script = [[]]
        rec = self.run_now()
        self.assertFalse(rec["ok"])
        self.assertIn("empty", rec["error"])
        self.assertEqual(len(self.chats_of()), 1)
        self.assertEqual(self.chats_of()[0]["id"], rec["chat"])

    def test_only_the_newest_chats_of_a_schedule_are_kept(self):
        self.schedule(keep_chats=2)
        ids = []
        for n in range(3):
            self.llama.script = [[f"answer {n}"]]
            ids.append(self.run_now(expect_runs=n + 1)["chat"])
            time.sleep(0.01)
        kept = [c["id"] for c in self.chats_of()]
        self.assertEqual(sorted(kept), sorted(ids[1:]))
        self.assertEqual(self.request("GET", f"/api/chats/get?id={ids[0]}")[0], 404)

    def test_invalid_turn_and_keep_values_are_reported_per_schedule(self):
        self.schedule(max_turns=0)
        entry = self.request("GET", "/api/schedules")[1]["schedules"][0]
        self.assertIn("max_turns", entry["error"])
        self.schedule(keep_chats="many")
        self.assertIn("keep_chats", self.request("GET", "/api/schedules")[1]["schedules"][0]["error"])


if __name__ == "__main__":
    unittest.main()
