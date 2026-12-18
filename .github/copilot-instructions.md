# RADo — agent instructions

RADo is a small, zero-dependency Python HTTP server ("KISS agent helper API") that sits between a browser client and a local llama-server. It serves the web UI, proxies OpenAI-style `/v1/*` requests to llama-server, exposes a sandboxed workspace file API and a web fetch/search API under `/api/*`, and serves static files otherwise.

## Layout

- `rado.py` — entrypoint and HTTP handler (`MiddlemanHandler`). Holds `CONFIG`, `TOOL_MODULES`, CLI args, the llama reverse proxy, and static file serving.
- `tools/files.py` — jailed workspace file API (`/api/files/*`).
- `tools/web.py` — SSRF-hardened web fetch and DuckDuckGo search (`/api/web/*`).
- `tools/memory.py` — LLM key-value memory with an append-only audit log, locks, freezes and revert (`/api/memory*`).
- `tools/commands.py` — user-defined shell command tools, opt-in with `--with-commands` (`/api/commands*`, definitions in `rado_commands.json` in the working directory).
- `public/` — browser UI: `index.html`, `styles.css`, `main.js`, `api.js` (`apiUrl`, `apiJson`), `storage.js` (localStorage), `memory_panel.js` (LLM memory editor), `commands_panel.js` (command tools editor), and the other focused client modules (`settings.js`, `files_db.js`, `state.js`, `logger.js`, `util.js`, `window_drag.js`), and `public/tools/*.js` (browser-only LLM tool schemas and handlers: sandbox, llama props, stage window).
- `README.md` — minimal project description.

Import convention: `rado.py` imports tool modules as `from tools import files as tool_files` (`tools/` is a namespace package with no `__init__.py`). Do not reintroduce `proxy_tools_*` names.

## Running

```bash
python3 rado.py --port 8080 --llama-url http://127.0.0.1:9931 --workspace ./.rado/workspace
```

Flags: `--host` (default `127.0.0.1`), `--port` (8080), `--llama-url`, `--workspace` (default `~/.rado/workspace`, created at startup), `--static-dir` (default `public/`), `--allow-private-web` (disables the web SSRF guard; avoid except for local testing), `--with-commands` (enables user-defined shell command tools; off by default).

## Hard constraints

- **Standard library only.** Do not add pip dependencies or a package manifest. Use `http.server`, `http.client`, `urllib`, `pathlib`, and so on.
- **Keep the workspace jail.** All client-supplied file paths go through `resolve_jailed_path` in `tools/files.py`. It rejects absolute paths, drive letters, `..`, NUL bytes, and symlinks that escape the workspace by raising `JailError` (mapped to HTTP 403).
- **Keep web SSRF protection.** Every outbound URL, including each redirect hop and the final URL, must pass `check_public_url`. Only the explicit `allow_private` flag may bypass it.
- **Keep the CSRF guard.** Every `POST`, `PUT`, `PATCH` and `DELETE` to `/api/*` must carry `X-RADo-Client: 1`, or `dispatch_write` returns 403. Client calls get it from `apiJson` in `public/api.js`.
- **Keep static-serving rules.** Never serve `.py` files, dotfiles, or paths outside `static_dir`.
- **Keep the CORS policy.** `send_cors_headers` allows only localhost, 127.0.0.1, and ::1 origins, and rejects `Origin: null`. Static assets use `allow_any=True`. Do not widen this without a clear reason.
- **Keep command-tool arguments inert.** In `tools/commands.py`, model-supplied text values are substituted unquoted into an `sh -c` line, so `check_value` must keep refusing anything but letters, digits and `: . _ - /`, a leading `-`, and `..` path segments. The model must never be able to write `rado_commands.json`: it stays outside the workspace, and the feature stays behind `--with-commands`.
- **Size limits:** uploads 50 MB (`max_upload_bytes`), web bodies 2 MB (`max_web_bytes`), web timeout 15 s, file reads capped at 100000 chars.

## Adding a tool module (server side)

1. Create `tools/<name>.py` with `handle_get(handler, path, query_str, config) -> bool` and/or `handle_post(handler, path, query_str, config) -> bool` (`handle_put`, `handle_delete` and `handle_patch` work the same way).
2. Return `True` only when the path was handled. Return `False` otherwise so the next module gets a chance.
3. Register the module in `TOOL_MODULES` in `rado.py`.
4. Raise `JailError` for path violations, and `FileNotFoundError`, `ValueError`, or `json.JSONDecodeError` for the matching errors. `dispatch_write` (POST, PUT, PATCH, DELETE) maps these to 403, 404, and 400. Other exceptions become 500. `do_GET` returns 400 for any error, and 403 for `JailError`.

Current endpoints:

- `GET /api/info` → `{"ok": true, "yolo": false}`
- `GET /api/files` (list, sorted by mtime), `GET /api/files/read` (line mode with `start_line`/`end_line`, or char mode with `offset`/`max_chars`), `GET /api/files/raw` (`download=1` for attachments)
- `POST /api/files/{upload,write,patch,append,rename,delete,backup}`. `patch` errors when the match count is greater than 1 unless `replace_all=true`. `backup` writes to `backups/<stem>_<timestamp>_<label><suffix>`. `list_workspace_files` skips `.git` and `__pycache__`.
- `GET /api/memory`, `GET /api/memory/audit`, `PUT`/`DELETE /api/memory/<key>`, `PATCH /api/memory/<key>/lock`, `POST /api/memory/{revert,freeze}` (`tools/memory.py`). Every change and every blocked model write appends a line to `memory_audit.jsonl`; HTTP callers are always actor `user`, and only the model is restricted by locks and freezes.
- `GET /api/commands`, `PUT`/`DELETE /api/commands/<name>`, `PATCH /api/commands/<name>/enabled` (`tools/commands.py`, 403 without `--with-commands`). A command with `problems` is stored disabled and cannot be enabled; each enabled command is added to the server-side tool schemas and run through `chat_tools.run`.
- `POST /api/web/fetch` with `{url, max_chars, raw}` (`max_chars` clamped to 200–60000, default 16000)
- `POST /api/web/search` with `{query, max_results}` (`max_results` clamped to 1–15)

`/v1/*` is a streaming reverse proxy to llama-server. SSE responses are detected by `Content-Type` and streamed with `read1`. Preserve that streaming behavior.

## Client-side changes

- Each `public/tools/*.js` module exports `schemas` (OpenAI function-calling JSON) and, for browser-only tools, handlers. The agent loop runs on the server (`tools/chats.py`): API-backed tools run there via `tools/chat_tools.py` with their schemas in `tools/chat_tool_schemas.json`, and client handlers are called only when the server forwards a browser-only tool call to the page. Scheduled runs (`tools/scheduler.py`) reuse the same engine. Register new browser-only tools the same way the existing modules do.
- Call `/api/*` through `apiUrl` and `apiJson` in `public/api.js` rather than raw `fetch`.
- LLM memory lives on the server (`tools/memory.py`, `memory.json` and `memory_audit.jsonl` in `--memory-dir`). The model's memory tools run in `tools/chat_tools.py`; the UI uses `/api/memory` through `public/memory_panel.js`. `getLlmMemory`/`saveLlmMemory` in `storage.js` now hold only the llama props snapshot.
- Keep the client free of build tooling. Plain ES modules are used.

## Validation

- There is no test suite, linter, or CI config. Do not invent tooling unless the task requires it.
- After backend changes, start the server and check the affected endpoints with `curl`, for example `curl -s http://127.0.0.1:8080/api/info`. Confirm that path traversal (`../`) returns 403, and that `.py` and dotfiles are not served.
- Check that `python3 rado.py --help` runs cleanly before reporting success.
- For a quick syntax check, run `python3 -m py_compile rado.py tools/*.py`.

## Code style

- Python: stdlib only, type hints on public functions as in `tools/files.py`, and `pathlib` for filesystem work.
- JavaScript: ES modules, `const`/`let`, and async/await.
- Comment only code that needs clarification.
- Keep changes surgical. Don't reformat unrelated code.
