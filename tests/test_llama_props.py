import http.client
import json
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import rado


class Upstream(BaseHTTPRequestHandler):
    status = 200
    body = b'{"model_path":"model.gguf","default_generation_settings":{"n_ctx":4096}}'
    paths = []

    def do_GET(self):
        self.paths.append(self.path)
        self.send_response(self.status)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, fmt, *args):
        pass


class LlamaPropsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old_url = rado.CONFIG["llama_url"]
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), rado.MiddlemanHandler)
        cls.threads = [threading.Thread(target=server.serve_forever, daemon=True)
                       for server in (cls.upstream, cls.server)]
        for thread in cls.threads:
            thread.start()

    @classmethod
    def tearDownClass(cls):
        for server in (cls.server, cls.upstream):
            server.shutdown()
            server.server_close()
        for thread in cls.threads:
            thread.join()
        rado.CONFIG["llama_url"] = cls.old_url

    def setUp(self):
        rado.CONFIG["llama_url"] = f"http://127.0.0.1:{self.upstream.server_port}"
        Upstream.status = 200
        Upstream.body = b'{"model_path":"model.gguf","default_generation_settings":{"n_ctx":4096}}'
        Upstream.paths.clear()

    def request(self, path="/api/llama/props", headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            conn.request("GET", path, headers=headers or {})
            response = conn.getresponse()
            return response.status, json.loads(response.read()), response.getheader("Access-Control-Allow-Origin")
        finally:
            conn.close()

    def test_props_from_configured_server_and_cors(self):
        status, props, cors = self.request("/api/llama/props?url=http://elsewhere", {"Origin": "null"})
        self.assertEqual(status, 200)
        self.assertEqual(props["default_generation_settings"]["n_ctx"], 4096)
        self.assertEqual(Upstream.paths, ["/props"])
        self.assertIsNone(cors)

    def test_upstream_errors_are_reported(self):
        Upstream.status = 503
        status, body, _ = self.request()
        self.assertEqual(status, 502)
        self.assertIn("503", body["error"])
        Upstream.status = 200
        Upstream.body = b"not json"
        status, body, _ = self.request()
        self.assertEqual(status, 502)
        self.assertIn("Could not load", body["error"])

    def test_unreachable_upstream_is_reported(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            rado.CONFIG["llama_url"] = f"http://127.0.0.1:{sock.getsockname()[1]}"
            status, body, _ = self.request()
        self.assertEqual(status, 502)
        self.assertIn("Could not load", body["error"])

    def test_non_object_and_oversized_response_rejected(self):
        for body in (b"[]", b"x" * (rado.CONFIG["max_web_bytes"] + 1)):
            Upstream.body = body
            status, result, _ = self.request()
            self.assertEqual(status, 502)
            self.assertIn("error", result)


if __name__ == "__main__":
    unittest.main()
