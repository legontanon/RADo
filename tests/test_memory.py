#!/usr/bin/env python3
"""Tests for server-side LLM memory: the /api/memory endpoints, the audit log and the model's memory tools.

Run: python3 -m unittest tests.test_memory   (from the repository root)
"""
import http.client
import json
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import rado
from tools import chat_tools


class MemoryCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), rado.MiddlemanHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        patcher = mock.patch.dict(rado.CONFIG, {"memory_dir": self.dir})
        patcher.start()
        self.addCleanup(patcher.stop)
        # Request logging goes to stderr by default; keep the test output readable.
        for name in ("log_message", "log_error"):
            quiet = mock.patch.object(rado.MiddlemanHandler, name, lambda *a: None)
            quiet.start()
            self.addCleanup(quiet.stop)

    def request(self, method, path, body=None, client_header=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            headers = {"X-RADo-Client": "1"} if client_header else {}
            data = None
            if body is not None:
                data = json.dumps(body).encode()
                headers["Content-Type"] = "application/json"
            conn.request(method, path, body=data, headers=headers)
            resp = conn.getresponse()
            return resp.status, json.loads(resp.read())
        finally:
            conn.close()

    def put(self, key, value, **extra):
        status, body = self.request("PUT", f"/api/memory/{key}", {"value": value, **extra})
        self.assertEqual(status, 200, body)
        return body["event_id"]

    def keys(self, session=None):
        return self.request("GET", "/api/memory" + (f"?session_id={session}" if session else ""))[1]

    def audit(self, query=""):
        return self.request("GET", f"/api/memory/audit{query}")[1]["events"]

    def model(self, name, args, session="sess_a", call="call_1"):
        return chat_tools.run(name, args, config=rado.CONFIG, stop=threading.Event(), max_output=4096, changed=[],
                              session_id=session, tool_call_id=call)


class MemoryApiTests(MemoryCase):
    def test_user_edits_are_stored_and_audited_newest_first(self):
        first = self.put("note", "hello")
        second = self.put("note", "hello world")
        state = self.keys()
        self.assertEqual(state["total_chars"], 11)
        self.assertFalse(state["frozen"])
        entry = state["keys"]["note"]
        self.assertEqual((entry["value"], entry["chars"], entry["locked"], entry["updated_by"]), ("hello world", 11, False, "user"))

        events = self.audit()
        self.assertEqual([e["id"] for e in events], [second, first])
        self.assertRegex(first, r"^mem_\d{13}_[0-9a-f]{4}$")
        self.assertRegex(events[0]["ts"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(entry["updated_at"], events[0]["ts"])
        self.assertEqual(events[1], {**events[1], "action": "set", "actor": "user", "old_value": None, "new_value": "hello",
                                     "char_delta": 5, "blocked": False, "reason": None, "session_id": None, "tool_call_id": None})
        self.assertEqual((events[0]["old_value"], events[0]["new_value"], events[0]["char_delta"]), ("hello", "hello world", 6))

        # state and history are separate files, and the log is one JSON object per line
        self.assertEqual(set(json.loads((self.dir / "memory.json").read_text())["keys"]), {"note"})
        lines = (self.dir / "memory_audit.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(line)["id"] for line in lines], [first, second])

    def test_writes_need_the_client_header(self):
        self.put("note", "v")
        for method, path, body in (("PUT", "/api/memory/note", {"value": "x"}), ("DELETE", "/api/memory/note", None),
                                   ("PATCH", "/api/memory/note/lock", {"locked": True}),
                                   ("POST", "/api/memory/freeze", {"frozen": True}),
                                   ("POST", "/api/memory/revert", {"event_id": "x"})):
            self.assertEqual(self.request(method, path, body, client_header=False)[0], 403, f"{method} {path}")
        state = self.keys()
        self.assertEqual((state["keys"]["note"]["value"], state["keys"]["note"]["locked"], state["frozen"]), ("v", False, False))

    def test_keys_are_percent_decoded_and_bad_requests_are_rejected(self):
        self.put("a%2Fb%20%C3%A9", "x")
        self.assertEqual(list(self.keys()["keys"]), ["a/b é"])
        self.assertEqual(self.request("PATCH", "/api/memory/a%2Fb%20%C3%A9/lock", {"locked": True}), (200, {"ok": True, "locked": True}))
        self.assertEqual(self.request("DELETE", "/api/memory/a%2Fb%20%C3%A9")[0], 200)
        self.assertEqual(self.keys()["keys"], {})

        self.assertEqual(self.request("PUT", "/api/memory/k", {"value": 5})[0], 400)
        self.assertEqual(self.request("PUT", "/api/memory/k", {"value": "v", "locked": "yes"})[0], 400)
        self.assertEqual(self.request("PUT", "/api/memory/a/b", {"value": "v"})[0], 404)
        self.assertEqual(self.request("DELETE", "/api/memory/missing")[0], 404)
        self.assertEqual(self.request("PATCH", "/api/memory/missing/lock", {"locked": True})[0], 404)
        self.assertEqual(self.request("PATCH", "/api/memory/k/lock", {"locked": 1})[0], 400)
        self.assertEqual(self.request("POST", "/api/memory/freeze", {"frozen": "yes"})[0], 400)
        self.assertEqual(self.request("POST", "/api/memory/revert", {"event_id": "mem_0_dead"})[0], 404)
        self.assertEqual(self.keys()["keys"], {})

    def test_a_locked_key_blocks_the_model_but_not_the_user(self):
        self.put("pinned", "keep", locked=True)
        self.assertEqual([e["action"] for e in self.audit()], ["lock", "set"])

        self.assertIn("locked this key", self.model("save_memory", {"key": "pinned", "value": "overwritten!"}, call="call_7"))
        self.assertIn("locked this key", self.model("delete_memory", {"key": "pinned"}))
        self.assertEqual(self.model("save_memory", {"key": "free", "value": "ok"}), 'Saved memory["free"].')
        self.assertEqual(self.keys()["keys"]["pinned"]["value"], "keep")

        blocked = self.audit("?key=pinned&actor=model")
        self.assertEqual([(e["action"], e["blocked"], e["reason"], e["old_value"], e["new_value"]) for e in blocked],
                         [("blocked", True, "key_locked", "keep", None), ("blocked", True, "key_locked", "keep", "overwritten!")])
        self.assertEqual((blocked[1]["session_id"], blocked[1]["tool_call_id"], blocked[1]["char_delta"]), ("sess_a", "call_7", 8))

        self.put("pinned", "user edit")
        self.assertEqual(self.keys()["keys"]["pinned"], {**self.keys()["keys"]["pinned"], "value": "user edit", "locked": True})
        self.request("PATCH", "/api/memory/pinned/lock", {"locked": False})
        self.assertEqual(self.model("delete_memory", {"key": "pinned"}), 'Deleted memory["pinned"].')
        self.assertEqual(self.audit("?limit=1")[0], {**self.audit("?limit=1")[0], "action": "delete", "actor": "model",
                                                     "old_value": "user edit", "new_value": None, "char_delta": -9})

    def test_a_session_freeze_blocks_only_that_chat_and_a_global_freeze_blocks_all(self):
        self.assertEqual(self.request("POST", "/api/memory/freeze", {"frozen": True, "session_id": "sess_a"})[1],
                         {"ok": True, "frozen": True, "scope": "session"})
        self.assertTrue(self.keys("sess_a")["frozen"])
        self.assertFalse(self.keys("sess_b")["frozen"])
        self.assertFalse(self.keys()["frozen"])
        self.assertIn("froze memory for this chat", self.model("save_memory", {"key": "k", "value": "a"}, session="sess_a"))
        self.assertEqual(self.model("save_memory", {"key": "k", "value": "b"}, session="sess_b"), 'Saved memory["k"].')
        self.assertEqual(self.audit("?session_id=sess_a")[0]["reason"], "session_frozen")
        self.put("k", "user can still write")

        self.assertEqual(self.request("POST", "/api/memory/freeze", {"frozen": True})[1]["scope"], "global")
        self.assertTrue(self.keys("sess_b")["frozen"])
        self.assertIn("froze memory", self.model("delete_memory", {"key": "k"}, session="sess_b"))
        self.assertEqual(self.audit("?session_id=sess_b")[0]["reason"], "global_frozen")

        self.request("POST", "/api/memory/freeze", {"frozen": False})
        self.assertTrue(self.keys("sess_a")["frozen"])  # the chat's own freeze survives lifting the global one
        self.request("POST", "/api/memory/freeze", {"frozen": False, "session_id": "sess_a"})
        self.assertEqual(self.model("save_memory", {"key": "k", "value": "c"}, session="sess_a"), 'Saved memory["k"].')
        self.assertEqual(self.keys()["keys"]["k"]["updated_by"], "model")

    def test_revert_restores_the_old_value_and_can_undo_a_creation_or_a_delete(self):
        created = self.put("k", "v1")
        updated = self.put("k", "v2")
        self.request("PATCH", "/api/memory/k/lock", {"locked": True})

        status, body = self.request("POST", "/api/memory/revert", {"event_id": updated})
        self.assertEqual((status, body["ok"], body["key"], body["restored"]), (200, True, "k", "v1"))
        self.assertEqual((self.keys()["keys"]["k"]["value"], self.keys()["keys"]["k"]["locked"]), ("v1", True))
        newest = self.audit("?limit=1")[0]
        self.assertEqual((newest["id"], newest["action"], newest["actor"], newest["old_value"], newest["new_value"]),
                         (body["new_event_id"], "revert", "user", "v2", "v1"))

        deleted = self.request("DELETE", "/api/memory/k")[1]["event_id"]
        self.assertEqual(self.request("POST", "/api/memory/revert", {"event_id": deleted})[1]["restored"], "v1")
        self.assertEqual(self.keys()["keys"]["k"]["value"], "v1")

        self.assertIsNone(self.request("POST", "/api/memory/revert", {"event_id": created})[1]["restored"])
        self.assertEqual(self.keys()["keys"], {})
        self.assertEqual(self.request("POST", "/api/memory/revert", {"event_id": created})[0], 400)

    def test_audit_filters_and_limit(self):
        self.put("a", "1")
        self.put("b", "2")
        self.model("save_memory", {"key": "a", "value": "3"}, session="sess_x")
        self.model("save_memory", {"key": "c", "value": "4"}, session="sess_y")
        self.assertEqual([e["new_value"] for e in self.audit()], ["4", "3", "2", "1"])
        self.assertEqual([e["new_value"] for e in self.audit("?key=a")], ["3", "1"])
        self.assertEqual([e["new_value"] for e in self.audit("?actor=user")], ["2", "1"])
        self.assertEqual([e["new_value"] for e in self.audit("?session_id=sess_x")], ["3"])
        self.assertEqual([e["new_value"] for e in self.audit("?actor=model&limit=1")], ["4"])
        self.assertEqual(self.request("GET", "/api/memory/audit?limit=many")[0], 400)

    def test_a_damaged_state_file_is_reported_and_not_overwritten(self):
        (self.dir / "memory.json").write_text("{not json")
        self.assertEqual(self.request("GET", "/api/memory")[0], 400)
        self.assertEqual(self.request("PUT", "/api/memory/k", {"value": "v"})[0], 500)
        with self.assertRaises(RuntimeError):
            self.model("save_memory", {"key": "k", "value": "v"})
        self.assertEqual((self.dir / "memory.json").read_text(), "{not json")
        self.assertFalse((self.dir / "memory_audit.jsonl").exists())


class MemoryToolTests(MemoryCase):
    def test_the_model_reads_plain_values_and_non_string_values_are_stored_as_json(self):
        self.assertEqual(self.model("get_memory", {}), "{}")
        self.assertEqual(self.model("save_memory", {"key": "obj", "value": {"n": 1}}), 'Saved memory["obj"].')
        self.put("note", "from the user")
        self.assertEqual(json.loads(self.model("get_memory", {})), {"obj": '{"n": 1}', "note": "from the user"})
        self.assertEqual(json.loads(self.model("get_memory", {"key": "note"})), {"note": "from the user"})
        self.assertEqual(self.model("get_memory", {"key": "nope"}), 'Key "nope" not found.')
        self.assertEqual(self.model("delete_memory", {"key": "nope"}), 'Key "nope" not found.')
        self.assertEqual(self.model("save_memory", {"value": "v"}), "Error: `key` is required.")
        with self.assertRaisesRegex(chat_tools.ToolError, "exceeds"):
            self.model("save_memory", {"key": "big", "value": "x" * 100_001})
        self.assertEqual(len(self.audit()), 2)  # only the two real writes were logged


if __name__ == "__main__":
    unittest.main()
