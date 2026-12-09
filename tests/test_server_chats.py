#!/usr/bin/env python3
"""End-to-end tests for server-side chats: a real RADo server against a scripted fake llama-server.

Run: python3 -m unittest tests.test_server_chats   (from the repository root)
"""
import http.client
import json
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
    (the stream blocks until set) or ("tool", name, args_json) entries."""

    def __init__(self):
        self.script: list[list] = []
        self.requests: list[dict] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.requests.append(body)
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

    def start_server(self):
        self.port = free_port()
        self.proc = subprocess.Popen(
            [sys.executable, str(ROOT / "rado.py"), "--port", str(self.port), "--llama-url", f"http://127.0.0.1:{self.llama.port}",
             "--workspace", str(Path(self.tmp.name) / "ws")],
            cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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

    TOOLS = [
        {"type": "function", "function": {"name": "write_user_file", "description": "w", "parameters": {"type": "object", "properties": {}}}},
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

        # the second model request carried the tool result, and the first carried the tool list
        self.assertEqual(self.llama.requests[0]["tools"][0]["function"]["name"], "write_user_file")
        self.assertEqual(self.llama.requests[1]["messages"][-1]["role"], "tool")

        self.stop_server()
        self.start_server()
        self.assertEqual([m["role"] for m in self.messages(sid)], ["user", "assistant", "tool", "assistant"])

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
        tools = self.TOOLS + [{"type": "function", "function": {"name": "create_chat", "description": "c", "parameters": {"type": "object", "properties": {}}}}]
        self.llama.script = [[("tool", "create_chat", json.dumps({"title": "Worker", "initial_message": "sub task"}))], ["worker says hi"], ["parent done"]]
        self.request("POST", "/api/chats/send", {"session": sid, "text": "delegate", "tools": tools, "system_prompt": "sys"})
        wait_for(self.finished(sid), what="parent end")
        result = json.loads(self.messages(sid)[2]["content"])
        self.assertEqual(result["reply"], "worker says hi")
        worker = self.session(result["session_id"])["session"]
        self.assertEqual(worker["parentId"], sid)
        self.assertEqual(worker["title"], "Worker")
        self.assertEqual([m["role"] for m in worker["messages"]], ["user", "assistant"])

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


if __name__ == "__main__":
    unittest.main()
