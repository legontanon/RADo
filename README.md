# RADo

RADo, a KISS agent helper API. Aimed at Rapid Application Development.

RADo is a small, zero-dependency Python HTTP server that sits between a browser client and a local [llama-server](https://github.com/ggml-org/llama.cpp). It:

- serves the web UI (`public/`),
- proxies OpenAI-style `/v1/*` requests to llama-server, streaming SSE responses,
- exposes a sandboxed workspace file API under `/api/files/*`,
- exposes a web fetch and search API under `/api/web/*`.

Only the Python standard library is used. There are no pip dependencies.

## Requirements

- Python 3
- A running llama-server instance (needed for `/v1/*` chat; the file and web APIs work without it)
- GDB, if core dump analysis is enabled

## Quick start

```bash
python3 rado.py --port 8080 --llama-url http://127.0.0.1:9931 --workspace ./.rado/workspace
```

Then open <http://127.0.0.1:8080> in a browser. For a usage guide to the UI, see <http://127.0.0.1:8080/ui_help.html> or [public/ui_help.html](public/ui_help.html).

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `--host` | `127.0.0.1` | Address to bind. |
| `--port` | `8080` | Port to listen on. |
| `--llama-url` | `http://127.0.0.1:9931` | Base URL of the llama-server that `/v1/*` is proxied to. |
| `RADO_API_KEY` (environment) | unset | Optional upstream API key. RADo sends it as `Authorization: Bearer …` for server-side chats and `/v1/*` proxy requests. Keep it in the server environment, not browser settings. |
| `--workspace` | `~/.rado/workspace` | Directory for user files. Created at startup if missing. |
| `--static-dir` | `public/` | Directory served for the web UI. |
| `--allow-private-web` | off | Disables the web fetch SSRF guard. Use only for local testing. |
| `--journal-units` | `llama-server` | Comma-separated systemd user units the `/api/journal` endpoint (and the `sysjournal_read` LLM tool) may read. |
| `--chats-dir` | `chats/` next to `--workspace` | Where server-side chats are stored, one JSON file per chat. Kept outside the workspace jail, so the model's file tools cannot reach it. |
| `--memory-dir` | the directory containing `--workspace` (`~/.rado`) | Where LLM memory is stored: `memory.json` and `memory_audit.jsonl`. Kept outside the workspace jail, so the model's file tools cannot reach it. |
| `--trace-tools` | off | Logs each tool name, description and parameter description in every chat request sent to llama-server (after pruning), to confirm what the model actually receives. Noisy; for debugging. |
| `--trace-tool-args` | off | Logs each tool call's raw JSON arguments exactly as llama-server streamed them, before parsing. Use it to tell whether a lost character (e.g. a trailing newline) was already missing upstream. Noisy; for debugging. |
| `--with-tasks` | off | Enables the `/api/tasks*` endpoints (server-side Python task sandbox). When off, those paths are not served. |
| `--with-gdb` | off | Enables read-only GDB core analysis for host files via `/api/gdb` and the `gdb_analyze` model tool. |
| `--with-commands` | off | Enables user-defined shell command tools (see [Command tools](#command-tools)): the `/api/commands` endpoints, the Commands settings tab, and one model tool per enabled command. Definitions are read from `rado_commands.json` in the working directory, which must be outside `--workspace`. |

## API overview

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/info` | Server status. |
| GET, POST | `/api/trace` | List debug tracepoints, or switch one on or off with `{name, enabled}` (`name` `*` = all). || GET | `/api/llama/props` | Read the configured llama-server's `/props` JSON object. |
| GET | `/api/files` | List workspace files, sorted by modification time. |
| GET | `/api/files/directories` | List workspace directories, including empty directories. |
| GET | `/api/files/events` | Server-Sent Events stream. Sends a `files` event when the workspace listing changes (checked every 3 s). The UI uses it to refresh the Explorer. |
| GET | `/api/files/read` | Read a file by line range (`start_line`, `end_line`) or character range (`offset`, `max_chars`). |
| GET | `/api/files/raw` | Fetch a file (`download=1` forces an attachment). |
| GET | `/api/journal` | Read-only `journalctl --user -u <unit>` output. `unit` must be in `--journal-units` (default `llama-server`, 403 otherwise). Also `lines` (1-2000, default 200; newest kept, `total_matches` reports the full count), `since`, `priority` (`emerg`…`debug`), `grep` (Python regex matched against each full output line, max 200 chars), `ignore_case`, and `mode=count` (returns `total`, `by_unit`, and a 5-line `sample`). |
| GET | `/api/commands` | User-defined command tools: `{file, commands: [{name, description, definition, args, timeout_s, enabled, problems}]}`. `problems` lists why a command cannot be enabled. `400` if `rado_commands.json` cannot be used. This and the other `/api/commands` endpoints answer `403` without `--with-commands`. |
| PUT | `/api/commands/<name>` | Create or replace a command. Body: `{name?, description, definition, args: [{name, description, type, mandatory, default}], timeout_s?, enabled?}`. A different `name` in the body renames it; `enabled` keeps its current value when omitted. A command with problems is saved disabled. Returns `{ok, command}`. |
| PATCH | `/api/commands/<name>/enabled` | Enable or disable a command. Body: `{enabled}`. `400` when enabling a command that has problems. |
| DELETE | `/api/commands/<name>` | Delete a command; `404` if it does not exist. |
| POST | `/api/gdb` | Analyze a core dump with GDB when `--with-gdb` is enabled. Body: `{"core": "/path/to/core", "executable": "/path/to/program", "commands": ["info threads", "thread apply all bt"]}`. Requires `X-RADo-Client: 1`. |
| POST | `/api/files/{upload,write,mkdir,rmdir,patch,sed,append,rename,delete,backup}` | Modify workspace files or directories (`mkdir` body: `{name}`; `rmdir` body: `{name, force}` removes only an empty directory unless `force=true`, which deletes its contents too). `patch` refuses multiple matches unless `replace_all=true`. `sed` applies ordered print/substitute/delete/replace/insert ops (`print` returns numbered lines) and defaults to `dry_run=true` (returns a diff without writing). Requires the `X-RADo-Client: 1` header. |
| POST | `/api/tasks/run` | Start a Python script in the task sandbox (see Security). Body: `{name, code, timeout_s}` (`timeout_s` 1-120, default 30). `name` identifies the task: letters, digits, `.`, `_` and `-`, at most 64 characters, with anything else turned into `-`; without it the name is `task-<crc32 of the code>`. Asynchronous: returns `202` with `{id, status: "running", dir}` immediately, where `id` is the task's name. The latest run's artifacts are in `tasks/<name>/` in the workspace (`script.py`, `stdout.txt`, `stderr.txt`, `result.json`). Running a name again moves them to `tasks/<name>/previous/1/` and shifts earlier runs to `previous/2/` and up; the 4 most recent earlier runs are kept and the oldest is deleted. Other files in the task directory are left alone. `400` while a task of that name is still running. Requires `X-RADo-Client: 1`. Only with `--with-tasks`. |
| GET | `/api/tasks` | List tasks by name (`id`), most recently started first, with `status` (`running` or `finished`). |
| GET | `/api/tasks/result` | Poll a task. Query: `id` (the task's name). Returns `{status: "running"}` until finished, then `{status: "finished", dir, ok, exit_code, timed_out, error, duration_ms, stdout, stderr, ...}`. A task the server was stopped during is reported as finished with `ok: false` and an `error`. `404` for unknown names. |
| POST | `/api/web/fetch` | Fetch a public URL as text. Body: `{url, max_chars, raw}`. Requires `X-RADo-Client: 1`. |
| POST | `/api/web/search` | DuckDuckGo search. Body: `{query, max_results}`. Requires `X-RADo-Client: 1`. `502` when DuckDuckGo answers with an anti-bot challenge instead of results. |
| GET | `/api/schedules` | List schedules from `schedules.json` with `next_run`, `last_run`, per-entry `error`, and `queued` count. |
| GET | `/api/schedules/runs` | Recent run records, newest last. Query: `limit` (default 50). |
| POST | `/api/schedules/run-now` | Queue a schedule to run now, including a disabled one (manual runs are authorized). Body: `{name}`. Returns `202`. Invalid schedules are rejected. Requires `X-RADo-Client: 1`. |
| GET | `/api/chats` | Snapshot of all chats: `sessions`, `running` ids, `partials` (text streamed so far by running chats), last `notices`, and the event `seq` to resume from. |
| GET | `/api/chats/get` | One chat plus its run state. Query: `id`. |
| GET | `/api/chats/events` | Server-Sent Events for every chat (messages, streamed text, run start/finish, notices, browser-tool requests). Query: `client` (a page id) and `after` (the `seq` from a snapshot). Sends `resync` when the reader fell too far behind; reload the snapshot then. |
| POST | `/api/chats/send` | Start a run. Body: `{session, text, model, reasoning_effort?, sampling, max_turns, max_tokens?, max_tool_output, system_prompt, tools}`. `reasoning_effort` is optional (`low`, `medium`, or `high`) and may depend on upstream support. `max_tokens` is the most the model may generate per turn (`0` or absent = no limit). Returns `202`, or `409` if that chat is already running. |
| POST | `/api/chats/stop` | Stop a run. Body: `{session}`. |
| POST | `/api/chats/{save,delete,import}` | Store, remove or bulk-add chats (`import` skips ids the server already has). Saving a running chat changes only its title. |
| POST | `/api/chats/tool-result` | The browser's answer to a `tool_request` event. Body: `{call_id, client, result}`. |
| GET | `/api/memory` | LLM memory for the editor: `{frozen, total_chars, keys: {<key>: {value, chars, locked, updated_at, updated_by}}}`. Query: `session_id` (makes `frozen` reflect that chat's freeze as well as the global one; `frozen_global` and `frozen_session` give each separately). |
| PUT | `/api/memory/<key>` | Create or edit a key as the user. Body: `{value, locked?}`. Returns `{ok, event_id}`. Percent-encode the key. |
| DELETE | `/api/memory/<key>` | Delete a key as the user. Returns `{ok, event_id}`; `404` if it does not exist. |
| PATCH | `/api/memory/<key>/lock` | Lock or unlock a key. Body: `{locked}`. The model cannot change or delete a locked key. |
| GET | `/api/memory/audit` | Audit events, newest first. Query: `key`, `session_id`, `actor` (`model` or `user`), `limit` (1-1000, default 50). |
| POST | `/api/memory/revert` | Restore a key to an audit event's `old_value` (removing the key if that was `null`). Body: `{event_id}`. Returns `{ok, key, restored, new_event_id}`. |
| POST | `/api/memory/freeze` | Make memory read-only for the model. Body: `{frozen, session_id?}`. Without `session_id` it applies to every chat (`scope: "global"`); with it, only to that chat (`scope: "session"`). |
| any | `/v1/*` | Streaming reverse proxy to llama-server. |

All `POST`, `PUT`, `PATCH` and `DELETE` requests to `/api/*` must send `X-RADo-Client: 1`. The bundled UI does this automatically. This blocks cross-site form or `text/plain` requests from other web pages (CSRF). For `curl`, add `-H "X-RADo-Client: 1"`.

For `/api/files/sed`, a range starting within the file and ending beyond it
includes the remaining lines through EOF. A range starting beyond EOF is rejected.

At UI startup, llama-server properties are cached in the browser's localStorage under
`llama_props` (they are not part of the LLM memory below). The `get_llama_props` tool reads that snapshot; reload the UI to
refresh it. If loading fails, the UI reports the error and removes the old snapshot.
Properties come from `--llama-url`, not a custom chat endpoint in settings.

## Server-side chats

The agent loop runs in the server (`tools/chats.py`), not in the browser. The server owns the chats, stored under `--chats-dir`, and keeps working when the page is reloaded or closed. A page attaches to the `/api/chats/events` stream and renders from it; after a reload it loads a snapshot, shows the text streamed so far and carries on.

- **Screen wake lock:** while any chat is running, a visible browser page requests a screen wake lock and releases it after the last run finishes. Browsers may release it when the page is hidden; the page requests it again when visible. This requires browser support and a secure context (such as localhost), and cannot prevent sleep after the page is hidden or closed.
- **Server-side tools:** the file, web, journal, task and memory tools and the chat-delegation tools (`create_chat`, `send_to_chat`, `list_chats`, `read_chat`) run on the server. Their schemas are defined on the server in `tools/chat_tool_schemas.json` (the task sandbox only with `--with-tasks`). With `--with-commands`, each enabled [command tool](#command-tools) is added as a server-side tool as well. The page sends only the schemas of its browser-only tools with each `send`, and the server adds its own; a page cannot replace a server-side schema.
- **Journal from the sandboxes:** both sandboxes can read the journal without the lines passing through chat context, with the same units (`--journal-units`) and filters as `sysjournal_read`. In `execute_js`, `await journal.read({ unit, lines, since, priority, grep })` returns an array of lines; the page fetches them from `/api/journal`, so the sandbox itself still has no network access. In `run_python_task`, `rado.journal.read(...)` takes the same options as keyword arguments. Both keep the newest `lines` (default 200, max 2000), and a unit that is not allowed is an error.
- **Browser-only tools:** `execute_js`, the Stage window tools and `get_llama_props` need a live page. The server forwards each call to the attached page. With no page attached the call fails at once with a "needs the browser UI" result. If the page disconnects while the call runs, it is reported as "interrupted, may or may not have completed". Either way the loop continues, and the model is told rather than the call being repeated.
- **Stopping:** the loop ends when the model stops calling tools, when you press Stop, or when the turn limit or the repeated-call guard trips. A reload does not stop it. A stop also cuts the model stream and records a result for any tool call that did not finish, so the history stays valid.
- **After a server restart:** tool calls that never got a result are given an "interrupted" result, so the chat can be continued. A run that was in progress is not resumed.
- **Chat endpoint setting:** the "Chat Completions URL" setting no longer affects chats; the server always calls `--llama-url`.
- **Upstream API keys:** set `RADO_API_KEY` in the server process environment. It is sent as a Bearer token and is not stored in the browser. When configured, it overrides any incoming `Authorization` header for `/v1/*` proxy requests.
- **Model and reasoning settings:** Storage & Settings uses the configured model ID and can optionally send `reasoning_effort` (`low`, `medium`, or `high`) with browser-started chats. The upstream provider must support that parameter.
- **Context meter:** the optional context limit in Storage & Settings controls only the browser's meter and warnings. Leave it blank to show usage without a maximum; it does not set the upstream model's context size or the server's token budget.
- **Max tokens per turn:** a Storage & Settings field, `0` (no limit) by default. When set, browser-started chats send it upstream as `max_tokens`, which caps thinking, reply and tool-call JSON together, and the server reserves that much context when it prunes history (see Limits). Scheduled runs have no cap.
- **Additional system instructions:** Storage & Settings can append browser-local instructions to RADo's built-in system prompt for new browser-started responses. They do not affect scheduled runs or responses already in progress.
- **Migration:** chats that older versions kept in the browser's localStorage are uploaded to the server on first load, then removed from localStorage.

## LLM memory

The model's persistent key-value memory (`get_memory`, `save_memory`, `delete_memory`) is stored by the server (`tools/memory.py`) in `--memory-dir`, in two files:

- `memory.json`: the current keys, each with `value`, `locked`, `updated_at` and `updated_by`, plus the freeze switches.
- `memory_audit.jsonl`: an append-only log, one JSON object per line, written before the state changes.

Every write, delete, lock change, revert and blocked model attempt adds one line:

```json
{"id": "mem_1796892270910_a4f9", "ts": "2026-12-10T12:19:30.910Z", "action": "set", "key": "stage1_testing",
 "actor": "model", "session_id": "sess_mxh8etar_cvtn5s", "tool_call_id": "MNZOnDtS3Mfw2sIZlieh2oRwDDbvqODW",
 "old_value": "...", "new_value": "...", "char_delta": 142, "blocked": false, "reason": null}
```

- `action` is `set`, `delete`, `lock`, `unlock`, `revert` or `blocked`. `actor` is `model` (the memory tools) or `user` (the UI or the HTTP API); `session_id` and `tool_call_id` are `null` for the user.
- `old_value` is `null` when the key is created and `new_value` is `null` when it is deleted. Values are stored in full, so a revert needs no patch chain. `char_delta` is the change in length.
- A blocked attempt has `action: "blocked"`, `blocked: true` and a `reason` of `key_locked`, `session_frozen` or `global_frozen`. `old_value` is the value that was kept and `new_value` is what the model tried to write (`null` for a delete). The model gets an error telling it not to retry.
- Locks and freezes restrict only the model. The user can always edit, delete and revert. A session freeze covers only that chat, not chats it delegates to.
- A key is 1-200 characters without control characters; a value is a string of at most 100000 characters. If the model passes a non-string value, it is stored as JSON text.
- If `memory.json` cannot be parsed, memory requests fail and the file is left untouched.

Storage & Settings in the UI lists the keys with lock, edit, history and delete controls, the two freeze switches, and the audit log with a Revert button on each change.

Memory that older versions kept in the browser's localStorage is uploaded on first load (keys the server already has are kept as they are), then removed from localStorage. Scheduled runs can now use the memory tools, because they no longer need a page.

## Security

- **Workspace jail:** file paths must stay inside `--workspace`. Absolute paths, `..`, drive letters, NUL bytes, and symlinks that escape the workspace are rejected with HTTP 403.
- **Web SSRF guard:** every fetch, including redirects, is checked against private, loopback, link-local, and reserved addresses.
- **Static files:** `.py` files, dotfiles, and paths outside `--static-dir` are never served.
- **CORS:** only localhost, `127.0.0.1`, and `::1` origins are allowed. `Origin: null` is rejected.
- **Task sandbox (guardrail, not a hard boundary):** disabled unless the server is started with `--with-tasks`. `/api/tasks/run` runs each script in a background thread that starts a separate `python -B -E -s` child process with a minimal environment, a 30-120 s wall-clock timeout, CPU, memory (512 MB), file-size, and open-file rlimits, and a 64 KB output cap per stream. An audit hook inside the child restricts file reads and directory listings to the workspace and Python installation, restricts writes to the workspace, and blocks sockets, `ctypes`, and subprocesses. The `rado` helper module gives scripts jailed file read, write, append, patch, and delete, plus read-only `journalctl` for units in `--journal-units` through `rado.journal.read(unit=None, lines=200, since="", priority="", grep="")`, which returns a list of lines. This does not isolate hostile code or prevent all filesystem metadata access. Scripts run as the server user and can still exploit CPython-level escapes. Use a container or namespace sandbox for untrusted code.
- **GDB core analysis:** off by default. `--with-gdb` permits the model and API clients to inspect core dumps and executables anywhere the server user can read, outside the workspace jail. Core dumps may contain secrets; outputs can be saved in the workspace or chat history. GDB runs with initialization files, auto-loaded scripts and debuginfod disabled, and only fixed read-only commands are accepted. This is not an OS sandbox: only analyze trusted files, and isolate the server if stronger protection is needed. It does not execute programs or builds.
- **Command tools:** off by default. `--with-commands` lets anyone who can reach the API define shell commands that run as the server user, so defining a command is arbitrary code execution on the host. Commands start in the workspace directory but are not confined to it, and inherit the server's environment except `RADO_API_KEY`. The model cannot write definitions; it supplies only argument values, which are refused unless they consist of letters, digits and `: . _ - /`, do not start with `-` and contain no `..` path segment, so a value cannot add shell syntax, an option or a parent-directory step. A value can still be an absolute path, and what a command does with its arguments is up to its definition: write `./#${file}` to keep a path relative, and do not define commands that can write outside the workspace (one that can overwrite `rado_commands.json` lets the model define commands). The server refuses to start with `--with-commands` when `rado_commands.json` would be inside the workspace.

Files hard-linked into the workspace share their contents with their other paths, even when those paths are outside the workspace. The model can also see saved memory and the contents of journals allowed by `--journal-units`; those are separate from the workspace jail.

Each GDB call starts a fresh session. Pass 1-20 commands, in order: `info threads`,
`info registers`, `info frame`, `info locals`, `info args`, `info sharedlibrary`,
`info files`, `bt` or `backtrace` (optionally followed by `full` or a positive frame
count), `thread apply all bt` or `thread apply all backtrace` (same options),
`thread NUMBER`, and `frame NUMBER`. Expressions and all other commands are rejected.
Calls time out after 30 seconds and fail if GDB emits more than 1 MiB. Matching
executables and debug symbols are needed for useful symbolized results.

## Command tools

With `--with-commands`, you can wrap shell command lines as tools for the model. Define them in the **Commands** tab of Storage & Settings, or edit `rado_commands.json` in the directory RADo is started from. The file is read again for every message and every call, so edits need no restart: a new command is offered from the next message, and a disabled one is refused at once. Each enabled command is offered to the model as a tool named after it, in browser chats and in scheduled runs with `use_tools`.

```json
{"commands": [{
  "name": "grep_logs",
  "description": "Search the workspace for a fixed string.",
  "definition": "grep -rn #?{ignore_case:-i} -F -e #${pattern} ./#${path} | head -n 200",
  "args": [
    {"name": "pattern", "description": "Text to find.", "type": "text", "mandatory": true},
    {"name": "path", "description": "File or directory.", "type": "text", "default": "."},
    {"name": "ignore_case", "description": "Ignore case.", "type": "flag", "default": false}
  ],
  "timeout_s": 30,
  "enabled": true
}]}
```

- `name`: up to 48 letters, digits and `_`, not starting with a digit. It cannot be the name of a built-in server tool. The settings tab also refuses the names of browser-only tools; in a hand-edited file, a command with such a name replaces the browser tool.
- `description`: what the model is told the tool does. Required.
- `definition`: the command line, run with `sh -c` in the workspace directory. Pipes, redirections and anything else the shell accepts are allowed.
- `args`: each has a `name` (up to 32 letters, digits and `_`), a `description`, a `type` (`text` or `flag`), `mandatory` (default `false`) and a `default` (a string for `text`, `true` or `false` for `flag`). The names `stdout`, `stderr` and `max_output` are reserved.
- `timeout_s`: 1-600, default 30. On timeout, or when the chat is stopped, the whole process group is killed.
- `enabled`: a command can be enabled only when it has no problems: a description and a definition, a definition that parses, and every argument it uses declared once. Saving a command with problems stores it disabled and reports them.

Expansion in a definition:

| Syntax | Result |
| --- | --- |
| `#${arg}` | The value of a text argument: `foo #${arg}` gives `foo argument`. |
| `#?{arg:text}` | `text` if the flag is true: `bar #?{flag:-d #${arg}}` gives `bar -d argument`. For a text argument, if it has a value. |
| `#!{arg:text}` | `text` if the flag is false: `bla #!{flag:blah}` gives `bla blah`. For a text argument, if it has no value. |
| `##${`, `##?{`, `##!{` | A literal `#${`, `#?{`, `#!{`. |

The `text` of a block can contain further expansions and blocks; other braces in it must be balanced. An optional text argument without a default expands to nothing.

Values from the model are substituted as they are, without quoting, which is safe because of what they may contain: a text value must consist of letters, digits and `: . _ - /`, must not start with `-`, must not contain a `..` path segment, and is at most 1024 characters. A flag must be `true` or `false`. A call with any other value, an unknown argument or a missing mandatory one is refused before anything runs. Your own defaults are not restricted.

> **Note:** when an argument is used as a file or directory name, precede it with `./` in the definition: write `cat ./#${file}`, not `cat #${file}`. A value may start with `/`, so without the prefix the model can name any path on the host, such as `/etc/passwd`. With it, that value becomes `.//etc/passwd`, which is inside the workspace, and because `..` segments are refused the path cannot climb back out. Symbolic links inside the workspace are still followed.

Every command also accepts three common arguments from the model:

- `stdout`, `stderr`: a workspace file name (jailed like other workspace paths). That stream is written to the file instead of being returned; naming the same file for both merges them. A file is cut at the upload limit (50 MB).
- `max_output`: the inline limit in characters for this call. It defaults to the chat's max tool output setting; larger output is saved to `outputs/` like other tool output. At most 1 MiB of each stream is captured.

The result reports `exit_code` (or a timeout), then stdout and stderr. Each run is logged with its expanded command line.

## Scheduler

RADo runs LLM prompts on a cron schedule. The scheduler starts with the server, regardless of `--with-tasks`.

Schedules live in `<workspace>/schedules.json`:

```json
{"schedules": [{"name": "daily-news", "cron": "0 8 * * *", "prompt": "...",
                "output": "scheduler/out/daily-news.md", "enabled": true, "use_tools": false,
                "max_turns": 6, "keep_chats": 10}]}
```

- `name`: unique, required. Letters, digits, `-`, `_`; starts with a letter or digit; up to 64 characters.
- `cron`: five fields (minute hour day-of-month month day-of-week), with `*`, lists, ranges, and steps. Uses the server's local time.
- `prompt`: the first user message of the run's chat.
- `output`: workspace-relative path. Defaults to `scheduler/out/<name>.md`. Jailed like other workspace paths.
- `enabled`: default `true`.
- `use_tools`: default `false`. Gives the run the server-side tools: workspace files, web search and fetch, the journal, chat delegation, `trace_control` (list or switch debug tracepoints), `run_python_task` when the server runs with `--with-tasks`, and the enabled command tools when it runs with `--with-commands`. Browser-only tools are never offered. A tool-enabled schedule can change workspace files, including `schedules.json`.
- `max_turns`: 1-50, default 6. The last turn is sent without tools, so the run ends in text.
- `keep_chats`: 0-1000, default 10. After each run, the oldest chats of this schedule beyond this number are deleted. `0` keeps them all.

Every run is a server-side chat (see above): it is stored with the other chats, titled `⏰ <name> · <start time>`, and appears in an open page's chat list while it runs, streaming like any chat. The run's final reply is written to `output`. Each record in `runs.jsonl` has a `chat` field with that chat's id, also for failed runs. A run with an empty reply is recorded as failed.

Cron fields use the server's local time zone. Disabled schedules do not fire from cron, but `POST /api/schedules/run-now` can still run them. Each run is appended to `<workspace>/scheduler/runs.jsonl`. Runs execute one at a time in FIFO order, so overlapping slots queue. If a slot was missed while the server was down, the scheduler runs that schedule once at startup. It does not backfill older slots. Invalid entries are reported per entry in `GET /api/schedules` and do not stop the other schedules.

## Limits

| Limit | Value |
| --- | --- |
| Upload size | 50 MB |
| Web response body | 2 MB |
| Web request timeout | 15 s |
| File read per call | 100,000 characters |
| Chat history budget | llama-server's context per slot, less the reserves below. No budget when llama-server reports no context size. |

RADo keeps each chat request within the model's context:

```
history budget = n_ctx per slot        (default_generation_settings.n_ctx from llama-server /props)
               - max tokens per turn   (the Storage & Settings field; 0 reserves nothing)
               - fixed overhead        (system prompt, tool schemas, 8 tokens per message for the chat template)
               - safety margin         (4% of n_ctx)
```

A request that fits is sent unchanged. For one that does not, RADo stubs older tool outputs and then drops the oldest messages in whole units (a `tool_calls` message together with its tool responses) until it fits. The system prompt and newest messages are kept. Each budget prune is logged. Server-side chats also independently stub old, large tool results, whether or not there is a budget.

- **Context size:** read from `/props` and re-read every 60 s, so it follows the llama-server configuration. If `/props` gives no `n_ctx`, for example because the upstream is not llama-server, nothing is pruned and no token counting happens.
- **Token counts:** each message is sent to llama-server's `/tokenize` once, when it is added to a chat, and the count is stored on the message as `_tokens` in the chat file. Messages that have no count yet (older chats, imported chats, messages edited or compacted in the page) are counted the next time their chat runs. Stored counts are not recomputed when llama-server loads a different model. If `/tokenize` does not answer, RADo logs a warning, estimates 3 characters per token, and tries again after 60 s.
- **Max tokens per turn at 0:** with no cap there is nothing to reserve, so only the safety margin is left free for the reply once history fills the context. Set the field to guarantee room.
- **`/v1/chat/completions` proxy requests:** the same budget applies, reserving the request's own `max_tokens` (or `max_completion_tokens`). Messages are counted per request, with repeated text served from an in-memory cache.
- **Approximations:** tool schemas are counted as their JSON and the template framing as a flat 8 tokens per message; the safety margin is there to absorb the difference from what the chat template actually renders.

## Logging

When `/dev/log` exists, RADo sends its logs to syslog, so journald keeps them. Request lines are logged at `info`, errors at `err`, and the startup banner at `notice`, each prefixed `RADo:`. Read them with `journalctl --user -g RADo` or `sysjournal`. The `/api/journal` endpoint reads only units listed in `--journal-units`, so add `rado` (or the name of the unit that runs RADo) to that list to view these logs through it. Without `/dev/log` (macOS, containers), logs go to stderr instead.

### Debug tracepoints

Noisy debug logging lives in named tracepoints (`tools`, `tool-args`; see `tools/trace.py`). They are off by default. `--trace-tools` and `--trace-tool-args` only set the initial state; any tracepoint can be switched at runtime from the browser console with `dbg.trace()` (list), `dbg.trace('tool-args', true)` or `dbg.trace('*', false)`, or via `POST /api/trace`. The setting lasts until the server restarts. The LLM can do the same with the `trace_control` tool and read the output with `sysjournal_read`.

### Running as a systemd user service

`systemd/rado.service` runs RADo as the user unit `rado`, with `--journal-units llama-server,rado`, so `/api/journal` can read its logs. It assumes the repo is cloned at `~/RADo`.

```bash
mkdir -p ~/.config/systemd/user
cp systemd/rado.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now rado
journalctl --user -u rado -g RADo
```

## Extending

Add a server-side tool module under `tools/` that exposes `handle_get` and/or `handle_post`, then register it in `TOOL_MODULES` in `rado.py`. Browser-only LLM tools go in `public/tools/*.js`; tools the server runs itself go in `tools/chat_tools.py`, with their schema in `tools/chat_tool_schemas.json`. See [.github/copilot-instructions.md](.github/copilot-instructions.md) for the full contract.

## Project layout

```
rado.py            entrypoint and HTTP handler
tools/files.py     jailed workspace file API
tools/web.py       web fetch and search API
tools/tasks.py     task endpoints (/api/tasks/*)
tools/task_runner.py  sandboxed child-process runner for tasks
tools/scheduler.py cron scheduler for LLM prompts (/api/schedules/*)
tools/chats.py     server-side chats: agent loop, event stream, /api/chats/*
tools/chat_store.py  chat persistence (one JSON file per chat)
tools/chat_tools.py  server-side execution of the file, web, journal and task tools
tools/chat_tool_schemas.json  schemas of the tools the server runs itself
tools/commands.py    user-defined shell command tools (/api/commands*, --with-commands)
tools/chat_text.py   think-tag parser, repeated-call guard, stale tool-output stubs
public/            browser UI (index.html, main.js wiring, api/storage/state client modules, UI modules, styles.css)
public/tools/      browser-only LLM tool modules
```


