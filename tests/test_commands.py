#!/usr/bin/env python3
"""Tests for user-defined shell command tools (tools/commands.py, --with-commands).

Run: python3 -m unittest tests.test_commands   (from the repository root)
"""
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from tests.test_server_chats import ServerCase, wait_for
from tools import chat_tools
from tools import commands


class TemplateTests(unittest.TestCase):
    def expand(self, template: str, **values) -> str:
        return commands.render(commands.parse_template(template), values)

    def test_expansion_and_conditionals(self):
        self.assertEqual(self.expand("foo #${arg}", arg="argument"), "foo argument")
        self.assertEqual(self.expand("bar #?{true_flag:-d #${arg}}", true_flag=True, arg="argument"), "bar -d argument")
        self.assertEqual(self.expand("bar #?{true_flag:-d #${arg}}", true_flag=False, arg="argument"), "bar ")
        self.assertEqual(self.expand("bla #!{false_flag:blah}", false_flag=False), "bla blah")
        self.assertEqual(self.expand("bla #!{false_flag:blah}", false_flag=True), "bla ")

    def test_a_text_argument_can_be_a_condition_and_blocks_nest(self):
        template = "grep #?{context:-C #${context} #!{quiet:-n}} x"
        self.assertEqual(self.expand(template, context="3", quiet=False), "grep -C 3 -n x")
        self.assertEqual(self.expand(template, context="", quiet=False), "grep  x")

    def test_shell_braces_and_escaped_markers_pass_through(self):
        self.assertEqual(self.expand("awk #?{first:'{print $1}'} ${HOME} ${#x} ##${arg} #", first=True),
                         "awk '{print $1}' ${HOME} ${#x} #${arg} #")

    def test_malformed_definitions_are_rejected(self):
        for bad in ("ls #${dir", "ls #?{long}", "ls #?{long:-l", "ls #${1dir}", "ls #!{:x}"):
            with self.subTest(definition=bad), self.assertRaises(commands.TemplateError):
                commands.parse_template(bad)


class CommandCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Path(tmp.name) / "ws"
        self.ws.mkdir()
        self.file = Path(tmp.name) / "rado_commands.json"
        self.config = {"with_commands": True, "workspace": self.ws, "commands_file": self.file}

    def define(self, name="show", definition="printf '%s\\n' #${word} #?{loud:LOUD} #!{loud:quiet}", **fields) -> dict:
        body = {"description": "Prints words.", "definition": definition, "enabled": True,
                "args": [{"name": "word", "type": "text", "mandatory": True},
                         {"name": "loud", "type": "flag"}], **fields}
        return commands.save_command(self.config, name, body)

    def call(self, name: str, args: dict, max_output: int = 4096, changed: list | None = None) -> str:
        return chat_tools.run(name, args, config=self.config, stop=threading.Event(), max_output=max_output,
                              changed=[] if changed is None else changed)


class EnablingTests(CommandCase):
    def offered(self) -> list[str]:
        return [t["function"]["name"] for t in commands.tool_schemas(self.config)]

    def test_a_command_with_problems_is_stored_disabled_and_cannot_be_enabled_until_fixed(self):
        saved = self.define(definition="echo #${word} #${missing} #${loud}")
        self.assertFalse(saved["enabled"])
        self.assertEqual(len(saved["problems"]), 2, saved["problems"])
        self.assertIn("'missing', which is not a declared argument", saved["problems"][0])
        self.assertIn("expands a flag", saved["problems"][1])
        self.assertEqual(self.offered(), [])
        with self.assertRaisesRegex(ValueError, "cannot be enabled"):
            commands.set_enabled(self.config, "show", True)
        with self.assertRaisesRegex(chat_tools.ToolError, "disabled"):
            self.call("show", {"word": "x"})

        self.assertTrue(self.define()["enabled"])
        self.assertEqual(self.offered(), ["show"])
        commands.set_enabled(self.config, "show", False)
        self.assertEqual(self.offered(), [])

    def test_names_of_built_in_tools_and_common_arguments_are_refused(self):
        self.assertIn("taken by a built-in tool", self.define(name="web_fetch")["problems"][0])
        saved = self.define(args=[{"name": "word"}, {"name": "loud", "type": "flag"}, {"name": "stdout"}])
        self.assertIn("'stdout' is reserved", saved["problems"][0])
        with self.assertRaisesRegex(ValueError, "Invalid command name"):
            self.define(name="rm -rf")

    def test_schema_lists_declared_and_common_arguments(self):
        self.define(args=[{"name": "word", "type": "text", "mandatory": True, "description": "A word."},
                          {"name": "loud", "type": "flag", "default": True}])
        fn = commands.tool_schemas(self.config)[0]["function"]
        self.assertEqual(list(fn["parameters"]["properties"]), ["word", "loud", "stdout", "stderr", "max_output"])
        self.assertEqual(fn["parameters"]["required"], ["word"])
        self.assertEqual(fn["parameters"]["properties"]["loud"], {"type": "boolean", "description": "(default: true)"})
        self.assertTrue(fn["description"].startswith("Prints words. Text arguments accept only"))

    def test_nothing_is_offered_or_run_without_the_server_flag(self):
        self.define()
        self.config["with_commands"] = False
        self.assertEqual(commands.tool_schemas(self.config), [])
        with self.assertRaisesRegex(chat_tools.ToolError, "--with-commands"):
            self.call("show", {"word": "x"})

    def test_an_unusable_file_offers_no_tools_and_is_not_overwritten(self):
        broken = '{"commands": [{"name": "ok", "description": "d", "definition": "true", "enabled": true}, {"name": "ok"}]}'
        self.file.write_text(broken, encoding="utf-8")
        self.assertEqual(commands.tool_schemas(self.config), [])
        with self.assertRaisesRegex(ValueError, "used more than once"):
            self.define()
        self.assertEqual(self.file.read_text(encoding="utf-8"), broken)


class RunTests(CommandCase):
    def test_values_defaults_and_flags_reach_the_shell(self):
        self.define()
        self.assertEqual(self.call("show", {"word": "a/b_c-1:2.txt", "loud": True}),
                         "exit_code: 0\n--- stdout ---\na/b_c-1:2.txt\nLOUD\n")
        self.assertEqual(self.call("show", {"word": "hi"}), "exit_code: 0\n--- stdout ---\nhi\nquiet\n")
        self.define(definition="echo #${word}; echo oops >&2; exit 3",
                    args=[{"name": "word", "type": "text", "default": "two words"}])
        self.assertEqual(self.call("show", {}), "exit_code: 3\n--- stdout ---\ntwo words\n\n--- stderr ---\noops\n")

    def test_values_that_could_add_shell_syntax_options_or_parent_steps_never_start_a_process(self):
        self.define()
        refused = ["a b", "a;id", "$(id)", "`id`", "'a'", '"a"', "a|b", "a&b", "a>b", "a\nb", "a*", "~", "a\\b", "é",
                   "-rf", "--help", "../a", "a/../b", "a/..", ".."]
        with mock.patch.object(commands.subprocess, "Popen") as popen:
            for value in refused:
                with self.subTest(value=value), self.assertRaises(chat_tools.ToolError):
                    self.call("show", {"word": value})
            for args in ({}, {"word": "a", "extra": "b"}, {"word": "a", "loud": "yes"}, {"word": ["a"]},
                         {"word": "a", "stdout": "../out.txt"}, {"word": "a", "stderr": "/tmp/out.txt"},
                         {"word": "a", "max_output": -1}):
                with self.subTest(args=args), self.assertRaises(chat_tools.ToolError):
                    self.call("show", args)
            popen.assert_not_called()

    def test_streams_go_to_workspace_files_when_named(self):
        self.define(definition="echo #${word}; echo oops >&2")
        changed: list = []
        result = self.call("show", {"word": "hi", "stdout": "logs/out.txt"}, changed=changed)
        self.assertEqual(result, 'exit_code: 0\nstdout: saved to "logs/out.txt" (3 bytes)\n--- stderr ---\noops\n')
        self.assertEqual((self.ws / "logs" / "out.txt").read_text(encoding="utf-8"), "hi\n")
        self.assertEqual(changed, ["logs/out.txt"])

        self.call("show", {"word": "hi", "stdout": "both.txt", "stderr": "both.txt"})
        self.assertEqual(sorted((self.ws / "both.txt").read_text(encoding="utf-8").split()), ["hi", "oops"])

    def test_max_output_defaults_to_the_run_setting_and_can_be_overridden(self):
        self.define(definition="echo #${word}#${word}#${word}#${word}")
        word = "x" * 20
        self.assertIn('saved to "outputs/show--xxxxxxxxxxxxxxxxxxxx.txt"', self.call("show", {"word": word}, max_output=50))
        self.assertIn(word * 4, self.call("show", {"word": word, "max_output": 500}, max_output=50))
        self.assertIn("saved to", self.call("show", {"word": word, "max_output": 10}))

    def test_timeout_kills_the_whole_pipeline(self):
        self.define(definition="echo started; sleep 30 | cat", args=[], timeout_s=1)
        began = time.monotonic()
        result = self.call("show", {})
        self.assertLess(time.monotonic() - began, 10)
        self.assertEqual(result, "status: timed out after 1 s and was killed\n--- stdout ---\nstarted\n")

    def test_stop_ends_a_running_command(self):
        self.define(definition="sleep 30", args=[])
        stop = threading.Event()
        threading.Timer(0.3, stop.set).start()
        began = time.monotonic()
        with self.assertRaises(chat_tools.StopRequested):
            chat_tools.run("show", {}, config=self.config, stop=stop, max_output=4096, changed=[])
        self.assertLess(time.monotonic() - began, 10)


class CommandServerTests(ServerCase):
    SERVER_ARGS = ["--with-commands"]

    def server_cwd(self) -> Path:
        return Path(self.tmp.name)  # rado_commands.json is read from the working directory

    def test_an_enabled_command_is_offered_to_the_model_and_run_by_the_server(self):
        self.assertEqual(self.request("PUT", "/api/commands/count_lines", {"description": "d", "definition": "wc -l"},
                                      client_header=False)[0], 403)
        body = {"description": "Counts lines of a workspace file.", "definition": "wc -l < ./#${file}", "enabled": True,
                "args": [{"name": "file", "type": "text", "mandatory": True}]}
        status, saved = self.request("PUT", "/api/commands/count_lines", body)
        self.assertEqual((status, saved["command"]["enabled"]), (200, True))
        self.request("PUT", "/api/commands/off", {**body, "enabled": False})
        self.request("POST", "/api/files/write", {"name": "three.txt", "content": "a\nb\nc\n"})

        sid = self.new_chat()
        self.llama.script = [[("tool", "count_lines", json.dumps({"file": "three.txt"}))],
                             [("tool", "count_lines", json.dumps({"file": "three.txt; id"}))], ["done"]]
        self.assertEqual(self.send(sid)[0], 202)
        wait_for(self.finished(sid), what="run end")

        msgs = self.messages(sid)
        self.assertEqual([m["role"] for m in msgs], ["user", "assistant", "tool", "assistant", "tool", "assistant"])
        self.assertEqual(msgs[2]["content"], "exit_code: 0\n--- stdout ---\n3\n")
        self.assertIn("Error executing count_lines: `file` may contain only", msgs[4]["content"])
        names = [t["function"]["name"] for t in self.llama.requests[0]["tools"]]
        self.assertIn("count_lines", names)
        self.assertNotIn("off", names)

        self.assertEqual(self.request("PATCH", "/api/commands/count_lines/enabled", {"enabled": False})[0], 200)
        self.assertEqual(self.request("DELETE", "/api/commands/off")[0], 200)
        self.assertEqual([(c["name"], c["enabled"]) for c in self.request("GET", "/api/commands")[1]["commands"]],
                         [("count_lines", False)])


class CommandsOffServerTests(ServerCase):
    def test_the_api_is_refused_without_the_flag(self):
        self.assertEqual(self.request("GET", "/api/commands")[0], 403)
        status, body = self.request("PUT", "/api/commands/x", {"description": "d", "definition": "id", "enabled": True})
        self.assertEqual(status, 403)
        self.assertIn("--with-commands", body["error"])
        self.assertFalse(self.request("GET", "/api/info")[1]["features"]["commands"])


if __name__ == "__main__":
    unittest.main()
