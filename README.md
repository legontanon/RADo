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

## Quick start

```bash
python3 rado.py --port 8080 --llama-url http://127.0.0.1:9931 --workspace ./.rado/workspace
```

Then open <http://127.0.0.1:8080> in a browser.

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `--host` | `127.0.0.1` | Address to bind. |
| `--port` | `8080` | Port to listen on. |
| `--llama-url` | `http://127.0.0.1:9931` | Base URL of the llama-server that `/v1/*` is proxied to. |
| `--workspace` | `~/.rado/workspace` | Directory for user files. Created at startup if missing. |
| `--static-dir` | `public/` | Directory served for the web UI. |
| `--allow-private-web` | off | Disables the web fetch SSRF guard. Use only for local testing. |
| `--journal-units` | `llama-server` | Comma-separated systemd user units the `/api/journal` endpoint (and the `sysjournal_read` LLM tool) may read. |
| `--context-max-chars` | `92000` | Character cap for `/v1/chat/completions` payloads (message content and tool-call JSON only). Older turns are pruned to fit. `0` disables pruning. |

## API overview

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/info` | Server status. |
| GET | `/api/files` | List workspace files, sorted by modification time. |
| GET | `/api/files/read` | Read a file by line range (`start_line`, `end_line`) or character range (`offset`, `max_chars`). |
| GET | `/api/files/raw` | Fetch a file (`download=1` forces an attachment). |
| GET | `/api/journal` | Read-only `journalctl --user -u <unit>` output. `unit` must be in `--journal-units` (default `llama-server`, 403 otherwise). Also `lines` (1-2000, default 200; newest kept, `total_matches` reports the full count), `since`, `priority` (`emerg`…`debug`), `grep` (PCRE2, max 200 chars), `ignore_case`, and `mode=count` (returns `total`, `by_unit`, and a 5-line `sample`). |
| POST | `/api/files/{upload,write,patch,sed,append,rename,delete,backup}` | Modify workspace files. `patch` refuses multiple matches unless `replace_all=true`. `sed` applies ordered print/substitute/delete/replace/insert ops (`print` returns numbered lines) and defaults to `dry_run=true` (returns a diff without writing). Requires the `X-RADo-Client: 1` header. |
| POST | `/api/web/fetch` | Fetch a public URL as text. Body: `{url, max_chars, raw}`. Requires `X-RADo-Client: 1`. |
| POST | `/api/web/search` | DuckDuckGo search. Body: `{query, max_results}`. Requires `X-RADo-Client: 1`. |
| any | `/v1/*` | Streaming reverse proxy to llama-server. |

All `POST /api/*` requests must send `X-RADo-Client: 1`. The bundled UI does this automatically. This blocks cross-site form or `text/plain` requests from other web pages (CSRF). For `curl`, add `-H "X-RADo-Client: 1"`.

## Security

- **Workspace jail:** file paths must stay inside `--workspace`. Absolute paths, `..`, drive letters, NUL bytes, and symlinks that escape the workspace are rejected with HTTP 403.
- **Web SSRF guard:** every fetch, including redirects, is checked against private, loopback, link-local, and reserved addresses.
- **Static files:** `.py` files, dotfiles, and paths outside `--static-dir` are never served.
- **CORS:** only localhost, `127.0.0.1`, and `::1` origins are allowed. `Origin: null` is rejected.

## Limits

| Limit | Value |
| --- | --- |
| Upload size | 50 MB |
| Web response body | 2 MB |
| Web request timeout | 15 s |
| File read per call | 100,000 characters |
| Chat payload budget (`/v1/chat/completions`) | 92,000 characters (`--context-max-chars`) |

Before forwarding a chat request, RADo stubs out all but the two newest `tool` outputs, then drops the oldest messages in whole units (a `tool_calls` message together with its tool responses) until the payload fits the budget. The system prompt and the newest messages are kept. Each prune is logged to stderr.

## Extending

Add a server-side tool module under `tools/` that exposes `handle_get` and/or `handle_post`, then register it in `TOOL_MODULES` in `rado.py`. Client-side tools go in `public/tools/*.js`. See [.github/copilot-instructions.md](.github/copilot-instructions.md) for the full contract.

## Project layout

```
rado.py            entrypoint and HTTP handler
tools/files.py     jailed workspace file API
tools/web.py       web fetch and search API
public/            browser UI (index.html, main.js, client_core.js, styles.css)
public/tools/      client-side LLM tool modules
```


