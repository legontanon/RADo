# RADo issue tracker

_Last updated: 2026-12-07 (post-service-migration)_

## Open issues

### 2. Startup banner not visible at notice level+
- **Status:** RESOLVED (2026-12-07)
- **Severity:** was low (observability)
- **Root cause:** the banner was always emitted, but lived inside the monolithic
  `llama-server.service` journal (RADo ran via `radobot start` alongside llama.cpp spam),
  and the old tooling could only see the first configured unit — so notice-level grep over
  10 days never surfaced it.
- **Fix:** RADo now runs as its own user service (`~/.config/systemd/user/rado.service`),
  giving it a clean, dedicated journal. Banner confirmed present and greppable:
  `journalctl --user -u rado -g Modules` returns the startup banner
  ("Modules: tools.files, tools.web, tools.sysjournal, tools.tasks").

### 3. tools.tasks not registered in session tool lists
- **Status:** RESOLVED (2026-12-07) — root cause was configuration, not code
- **Severity:** was medium (feature gap)
- **Root cause:** the server was NOT running with `--with-tasks` (contrary to earlier notes);
  the startup banner explicitly showed "Tasks: disabled (--with-tasks to enable)". Task tools
  were never registered because the feature flag was off.
  - Cosmetic nit (optional, not filed as issue): the banner lists `tools.tasks` under
    "Modules" even when tasks are disabled — slightly misleading.
- **Fix:** restarted with `--with-tasks` under the new rado.service. User's choice: keep the
  flag disabled by default in the repo's unit file (opt-in per deployment).
- **Follow-up:** `run_python_task` is now exposed to the LLM only when `--with-tasks` is set
  (`/api/info` → `features.tasks`). End-to-end run verified by the in-app LLM. The audit hook
  blocked stdlib `mimetypes` reads of `/etc/mime.types`; fixed in `tools/task_runner.py` by
  disabling `mimetypes.knownfiles` before the hook is installed.

## Resolved

- **sysjournal_read zero-match surfacing as error (old issue #1):** RESOLVED in d628b5b
  (verified live 2026-12-07) — no-match grep returns `total_matches: 0` cleanly, real errors
  (bad unit) still propagate.
- **sysjournal_read grep broken (PCRE2 / -g path):** FIXED in d628b5b (pushed).
  `ignore_case` / `(?i)` handled by Python re. The zero-match rough edge was verified resolved
  on the same fix.
- **RADo deployment (2026-12-07):** migrated from `radobot start` inside llama-server.service
  to a dedicated user service `rado.service` ("RADo KISS agent helper API"). Own journal,
  `--with-tasks` flag on, systemd unit file kept intentionally with tasks disabled in repo
  (opt-in). Linger to be set by owner.

## Notes
- Banner/tool-registration observability is now trivially greppable per-unit:
  `journalctl --user -u rado`.
- Remaining to-do (owner): `loginctl enable-linger lego` so rado survives logout/boot.