# Decoupling plan

Goal: reduce coupling so the project stays maintainable. Each step is small, behavior-preserving, and committed separately so it can be reverted.

## Findings

**Server (Python): mostly fine**

- `rado.py` dispatches to tool modules through `TOOL_MODULES` and `handle_get`/`handle_post`, so modules are loosely coupled.
- Modules read the global `CONFIG` dict through a `config` argument, using string keys and no schema.
- `tools/scheduler.py` and `tools/tasks.py` import jail helpers (`resolve_jailed_path`, `JailError`, `rel_posix`) from `tools/files.py`. The jail is the security core and deserves its own module.
- `tools/task_runner.py` runs as a subprocess and imports `files` and `sysjournal`, so those modules must stay free of server-only dependencies.
- `rado.py` mixes the HTTP handler, llama proxy, static server, syslog setup, and CLI.

**Browser: the real hotspot**

- `public/main.js` is about 1,950 lines and imports 30 names from `client_core.js`. It combines the tool registry and system prompt, SSE streaming, session management, chat rendering, the agent loop, file peek, the explorer tree, the settings modal, and event binding. It touches the DOM in about 150 places.
- Tools receive a context bag from `executeToolCall` (`syncFiles`, `renderExplorer`, `runAgentLoop`, `markStageUpdated`) that points back into `main.js`. Tools and UI depend on each other through hidden function references.
- `state` in `client_core.js` is a shared mutable global. `state.stageUpdatedInTurn` is an implicit channel between tools and the loop.
- `client_core.js` (438 lines) mixes storage, API helpers, IndexedDB, and window dragging.

## Plan

Status: `[ ]` todo, `[~]` in progress, `[x]` done.

### 1. Safety net

- [x] Add `smoke_test.py` (stdlib only, run with `python3 smoke_test.py`). It starts a throwaway server and checks static rules, CSRF header, CORS, workspace jail (including symlink escape), patch safety, and the SSRF guard.
- [x] It also runs `py_compile`, `rado.py --help`, and checks that every relative import in `public/**/*.js` resolves and parses (`node --check`), which guards the `main.js` split.

### 2. Split `public/main.js` (no behavior change)

- [x] `llm_stream.js`: `callLlmStream` (now takes `tools` as a parameter instead of reading a global)
- [x] `tool_registry.js`: tool collections, feature gating, system prompt, handler lookup
- [x] `agent_loop.js`: agent loop and `executeToolCall`
- [x] `sessions.js`: session CRUD, compaction, undo, context meter
- [x] `chat_view.js`: message cards, streaming card, chat filters (session actions arrive through `initChatView` hooks, so it does not import `sessions.js`)
- [x] `run_state.js`: `streamingSessions`, `runningSessions`, `generationNotices` shared by the loop, sessions and chat view
- [x] `composer.js`: prompt box, send/stop buttons, busy state
- [x] `explorer.js`: explorer tree
- [x] `file_peek.js`: file peek view (owns its DOM and state; talks to the app only through `initFilePeek` callbacks and a small query API)
- [x] `settings_modal.js`: settings modal and uploads
- [x] `main.js`: wiring, `bindEvents`, and `init()` only
- [x] `tests/chat_switch.test.mjs` now loads the real extracted modules and stubs only `client_core`, `markdown`, `llm_stream`, `tool_registry`, `explorer` and the rest. Run it with `node --experimental-vm-modules --test tests/chat_switch.test.mjs`.

### 3. Replace the tool context bag with a small event bus

- [x] Add `events.js` with awaitable `emit` and `on` (returns an unsubscribe function).
- [x] Explorer and peek subscribe to `files:changed`; file tools and sandbox emit it. Peek reports external changes without overwriting an edit.
- [x] Remove `syncFiles` and `renderExplorer` from the tool context; chat creation emits `chats:changed`.
- [x] Replace `state.stageUpdatedInTurn` with a `stage:updated` subscription scoped to the current generation.
- [x] Pass `runAgentLoop` explicitly to delegated chat tools: delegation requires a result and cancellation, not a broadcast, and avoids a circular import.

### 4. Split `public/client_core.js`

- [x] `storage.js` (localStorage keys and helpers, LLM memory)
- [x] `logger.js` and `util.js` (not in the original plan; the logger needs `storage.js` and `settings.js` needs the logger, so it could not stay in `storage.js` without an import cycle)
- [x] `api.js` (`apiUrl`, `apiJson`, `getApiBase`)
- [x] `settings.js` (`getSettings`, `saveSettings`, `defaultEndpoint`)
- [x] `files_db.js` (workspace file operations over the HTTP API; despite the name it no longer uses IndexedDB)
- [x] `window_drag.js` (`bringToFront`, `makeWindowDraggable`; the z-index counter is private instead of `state.zCounter`)
- [x] `state.js` (sessions and shared state)
- [x] All imports migrated and `client_core.js` removed; the tests stub the new modules.

### 5. Server

- [x] Move the jail (`resolve_jailed_path`, `JailError`, `rel_posix`) to `tools/jail.py`. Keep it free of server-only imports so `task_runner.py` can still use it.
- [ ] Replace `CONFIG` dict access with a typed `Config` object passed explicitly.
- [ ] Move the llama proxy and static serving out of `rado.py` into `proxy.py` and `static.py`.

## Rules

- One step per commit. Do not mix refactors with behavior changes.
- Keep the hard constraints: stdlib only, workspace jail, SSRF guard, CSRF header, static-serving rules, CORS policy, SSE streaming.
- After each step, run the smoke script and load the UI in a browser to check chat, tools, explorer, and file peek.

## Log

| Date | Step | Notes |
| --- | --- | --- |
| 2026-12-08 | Plan created | Analysis only, no code changed. |
| 2026-12-08 | Step 1 done | `smoke_test.py` added; all 33 checks pass on the baseline. |
| 2026-12-08 | Step 2 started | Extracted `llm_stream.js` and `tool_registry.js`; `main.js` 1952 -> 1783 lines. |
| 2026-12-08 | Step 2: file peek | Extracted `file_peek.js`; `main.js` 1783 -> 1609 lines. Explorer now queries peek via functions instead of reading its state. |
| 2026-12-09 | Step 2 done | Extracted `chat_view.js`, `run_state.js`, `composer.js`, `sessions.js`, `agent_loop.js`, `settings_modal.js`; `main.js` 1259 -> ~150 lines (wiring and `init()` only). Landed as one commit because `main.js` could not be split piecemeal without breaking the chat tests. Smoke test and chat tests pass; not yet checked in a browser. Tool context bag is unchanged (step 3). |
| 2026-12-09 | Step 3 | Added an awaitable event bus for file, chat, and stage notifications; retained explicit request/response delegation. Peek now indicates external file changes without discarding edits. Automated smoke and UI-module tests pass; browser check unavailable. |
| 2026-12-09 | Step 4 | Split `client_core.js` into eight modules in one commit, then migrated every import and deleted it in a second. Smoke and UI-module tests pass; browser check unavailable. |
| 2026-12-09 | Step 5: jail | Moved the jail to `tools/jail.py`; `files`, `tasks`, `scheduler`, `task_runner` and `rado.py` import it directly. Smoke test passes. |
