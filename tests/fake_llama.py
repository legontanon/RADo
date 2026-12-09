#!/usr/bin/env python3
"""Hostile fake llama-server for Playwright / SSE parser stress testing."""
import json
import socket
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 9931


def sse_frame(content: str = "", finish_reason: str | None = None) -> bytes:
    payload = {
        "id": "chatcmpl-mock",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": "fake-llama",
        "choices": [{
            "index": 0,
            "delta": {"content": content} if content else {},
            "finish_reason": finish_reason,
        }],
    }
    return f"data: {json.dumps(payload)}\n\n".encode("utf-8")


class FakeLlamaHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send_json(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def _start_sse(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

    def _extract_last_prompt(self, body: dict) -> str:
        messages = body.get("messages", [])
        if not messages:
            return ""
        content = messages[-1].get("content", "")
        if isinstance(content, list):
            return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
        return str(content)

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send_json(200, {"status": "ok"})
            return
        self._send_json(404, {"error": {"message": "not found"}})

    def do_POST(self) -> None:
        if self.path != "/v1/chat/completions":
            self._send_json(404, {"error": {"message": "not found"}})
            return

        length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(length) or b"{}")
        prompt = self._extract_last_prompt(body)

        # 1. Exact llama.cpp 400 context-overflow payload
        if "__OVERFLOW__" in prompt:
            self._send_json(400, {
                "error": {
                    "code": 400,
                    "message": "request (40960 tokens) exceeds the available context size (32768 tokens), try increasing it",
                    "type": "exceed_context_size_error",
                    "n_prompt_tokens": 40960,
                    "n_ctx": 32768,
                }
            })
            return

        self._start_sse()

        # 2. Hard TCP drop mid-stream (no [DONE], forces IncompleteRead / network error)
        if "__DISCONNECT__" in prompt:
            for chunk in ("Starting ", "response before ", "socket dies..."):
                self.wfile.write(sse_frame(chunk))
                self.wfile.flush()
                time.sleep(0.05)
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            return

        # 3. Pathological split-token chunking (mid-tag, mid-fence, mid-JSON)
        if "__SPLIT__" in prompt:
            fragments = [
                "<th", "ink>", "Split ", "reason", "ing</th", "ink>\n\n",
                "``", "`json\n", '{"ke', 'y": "val', 'ue"}\n`', "``\n",
                "Done.",
            ]
        else:
            fragments = ["Mock ", "response ", "OK."]

        for frag in fragments:
            self.wfile.write(sse_frame(frag))
            self.wfile.flush()
            time.sleep(0.03)

        self.wfile.write(sse_frame(finish_reason="stop"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


if __name__ == "__main__":
    print(f"Fake llama-server listening on http://127.0.0.1:{PORT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), FakeLlamaHandler).serve_forever()
    