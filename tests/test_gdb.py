"""Tests for the opt-in GDB core analysis tool."""

import hashlib
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from tools import chat_tools, chats
from tools import gdb as gdb_tool


class GdbToolTests(unittest.TestCase):
    def test_schema_and_handler_are_disabled_by_default(self):
        names = {item["function"]["name"] for item in chats.native_tool_schemas({})}
        self.assertNotIn("gdb_analyze", names)
        names = {item["function"]["name"] for item in chats.native_tool_schemas({"with_gdb": True})}
        self.assertIn("gdb_analyze", names)
        with self.assertRaisesRegex(chat_tools.ToolError, "disabled"):
            chat_tools.run("gdb_analyze", {}, config={}, stop=threading.Event(), max_output=1000, changed=[])

    def test_rejects_commands_before_starting_gdb(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "file")
            Path(path).touch()
            commands = ["shell id", "python print(1)", "bt\nshell id", "print f()",
                        "thread 1; shell id", "info locals extra", "set variable x=1"]
            with mock.patch.object(gdb_tool.subprocess, "Popen") as popen:
                for command in commands:
                    with self.subTest(command=command), self.assertRaisesRegex(ValueError, "not allowlisted"):
                        gdb_tool.analyze(path, path, [command])
                popen.assert_not_called()

    def test_invalid_core_is_reported(self):
        if not shutil.which("gdb"):
            self.skipTest("GDB is not installed")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "not-a-core"
            path.write_text("not a core")
            with self.assertRaisesRegex(ValueError, "could not load the core"):
                gdb_tool.analyze(str(path), "/bin/true", ["info threads"])

    def test_core_inspection_and_autoload_disabled(self):
        if not shutil.which("gdb") or not shutil.which("gcc"):
            self.skipTest("GDB and GCC are required for the core fixture")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "fixture.c"
            exe = root / "fixture"
            core = root / "core"
            marker = root / "autoloaded"
            source.write_text("int main(void) { int value = 42; return value; }\n")
            subprocess.run(["gcc", "-g", "-O0", str(source), "-o", str(exe)], check=True,
                           capture_output=True)
            made = subprocess.run(
                ["gdb", "-nx", "-q", "-batch", "-ex", "break main", "-ex", "run",
                 "-ex", f"generate-core-file {core}", str(exe)],
                capture_output=True, text=True, timeout=30,
            )
            if not core.exists():
                self.skipTest(f"Cannot generate core fixture: {made.stderr.strip()}")
            (root / "fixture-gdb.py").write_text(
                f"open({str(marker)!r}, 'w').write('unsafe')\n")
            subprocess.run(
                ["gdb", "-nx", "-q", "-batch", "-iex", "set auto-load safe-path /",
                 "-ex", "info files", str(exe)], check=True, capture_output=True, timeout=30,
            )
            self.assertTrue(marker.exists(), "positive control: GDB must load the fixture script")
            marker.unlink()
            core_hash = hashlib.sha256(core.read_bytes()).digest()
            result = chat_tools.run(
                "gdb_analyze",
                {"core": str(core), "executable": str(exe),
                 "commands": ["info threads", "thread apply all bt", "thread 1", "frame 0", "info locals", "bt"]},
                config={"with_gdb": True, "workspace": root}, stop=threading.Event(),
                max_output=100000, changed=[],
            )
            self.assertIn("main", result)
            self.assertIn("value", result)
            self.assertFalse(marker.exists())
            self.assertEqual(hashlib.sha256(core.read_bytes()).digest(), core_hash)


if __name__ == "__main__":
    unittest.main()
