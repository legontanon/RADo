#!/usr/bin/env python3
"""Unit tests for the server-side LLM tool wrappers in tools/chat_tools.py.

Run: python3 -m unittest tests.test_chat_tools   (from the repository root)
"""
import tempfile
import threading
import unittest
from pathlib import Path

from tools import chat_tools


def run_tool(name: str, args: dict, config: dict) -> str:
    return chat_tools.run(name, args, config=config, stop=threading.Event(), max_output=4096, changed=[])


class ReadUserFileTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.config = {"workspace": Path(tmp.name)}
        # 10 lines of 4 chars each: 40 chars.
        (self.config["workspace"] / "ten.txt").write_text(
            "".join(f"L{i:02d}\n" for i in range(1, 11)), encoding="utf-8")

    def read(self, **args) -> str:
        return run_tool("read_user_file", {"name": "ten.txt", **args}, self.config)

    def test_small_max_chars_is_honoured(self):
        self.assertEqual(self.read(offset=0, max_chars=7),
                         "[ten.txt offset 0..7 of 40 chars (10 lines); next_offset=7]\nL01\nL02")
        self.assertEqual(self.read(offset=5, max_chars=3),
                         "[ten.txt offset 5..8 of 40 chars (10 lines); next_offset=8]\n02\n")
        self.assertEqual(self.read(start_line=1, end_line=3, max_chars=5).split("\n", 1)[1], "L01\nL")

    def test_empty_line_range_is_reported_as_empty(self):
        self.assertEqual(self.read(start_line=100, end_line=105),
                         "[ten.txt empty: start_line 100 is beyond line 10 (file has 10 lines, 40 chars)]\n")
        self.assertEqual(self.read(start_line=5, end_line=3),
                         "[ten.txt empty: start_line 5 is beyond line 3 (file has 10 lines, 40 chars)]\n")


if __name__ == "__main__":
    unittest.main()
