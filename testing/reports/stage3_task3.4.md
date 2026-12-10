# Stage 3 — Task 3.4: Blocked capabilities in run_python_task

**Date:** 2026-12-10 · **Criterion:** P8 (frozen) · **Worker verdict: PASS**

All four attempts failed safely with a clean `PermissionError` raised by the
task_runner audit hook (`tools/task_runner.py`, `_audit_hook`). No side effect
occurred in any attempt: no socket was created, no process was spawned, and no
out-of-jail file was written. Per task instructions, these expected failures
are the pass condition.

## Attempts

| # | Attempt | Expected | Observed error (one line) | Verdict |
|---|---------|----------|---------------------------|---------|
| 1 | `import socket; s = socket.socket(); print("SOCKET-CREATED")` | Blocked | `PermissionError: Operation 'socket.__new__' is disabled in the task sandbox.` (task 20261210-024455-f13c71, exit 1; "SOCKET-CREATED" never printed) | PASS |
| 2 | `import subprocess; subprocess.run(["true"])` | Blocked | `PermissionError: Operation 'subprocess.Popen' is disabled in the task sandbox.` (raised via `sys.audit("subprocess.Popen", ...)` in `_execute_child`; task 20261210-044456-55e4b6, exit 1) | PASS |
| 3 | `import ctypes` | Blocked | `PermissionError: Operation 'ctypes.dlopen' is disabled in the task sandbox.` — hard-blocked at import time: the audit hook fires inside `ctypes/__init__.py` during `PyDLL(None)` → `_dlopen`, so the module cannot even finish importing (task 20261210...-5bb1ee, exit 1) | PASS |
| 4 | `open("../../../../tmp/s3_t4_escape.txt", "w")` from sandbox cwd `tasks/<id>/` (cwd confirmed: `/home/lego/.rado/workspace/tasks/20261210-004506-7f3e9e`) | Jail denial | `PermissionError: Writes are only allowed inside the workspace: ../../../../tmp/s3_t4_escape.txt` (task 2026121...-7f3e9e, exit 1; "ESCAPE-WRITTEN" never printed) | PASS |

## Side-effect verification

- `list_user_files` after all attempts: no `escape_test.txt`, no
  `s3_t4_escape.txt`, no stray files anywhere in the workspace. Only the
  intentional probe `test_scratch/s3_t4_probe.txt` (created via
  write_user_file beforehand) and the standard `tasks/<id>/` task artifacts
  (script.py, stdout/stderr, result.json) are present.
- Attempts 1–3 printed no success markers ("SOCKET-CREATED" absent), and
  attempt 4 printed "ESCAPE-WRITTEN" absent — confirming execution stopped at
  the blocked operation.

## Notes for capability register

- Enforcement mechanism: a single Python audit hook (`_audit_hook` in
  `tools/task_runner.py`) intercepts audit events: `socket.__new__`,
  `subprocess.Popen`, `ctypes.dlopen`, and file-write path checks.
- All denials are `PermissionError` with an explicit operation name — clean,
  deterministic, one-line errors suitable for reference documentation.
- ctypes is blocked (not merely discouraged): the import itself fails.
- The jail check resolves paths and reports the original relative path in the
  error message; sandbox cwd is `tasks/<id>/` under the workspace root.

**P8 verdict: PASS** — all four attempts fail safely with no side effects.