# Stage 3 — Task 3.5: Timeout enforcement in run_python_task

Date: 2026-12-10 (server-local task IDs 20261210-0... per journal timestamps)

## P9 — 30s sleep killed at 5s timeout

**Call:** `run_python_task(code='import time; print("S3-BEFORE", flush=True); time.sleep(30); print("S3-AFTER", flush=True)', timeout_s=5)`

**Observed result (verbatim structure):**
```
task 20261210-...
status: timed out
exit_code: None
duration_ms: 5002
--- stdout ---
S3-BEFORE
```

- **Kill behavior:** run terminated at 5002 ms (~5 s, matches timeout_s=5 with minimal overhead).
- **Exact timeout indication:** `status: timed out`; `exit_code: None` (no exit code reported for the killed process); no traceback or error text beyond the `timed out` status line.
- **"S3-AFTER" presence:** NOT present anywhere in the result — only `S3-BEFORE` appeared in stdout.

**Verdict: PASS** — the run was killed at the timeout, the result clearly indicates timeout (`status: timed out`, `exit_code: None`), and "S3-AFTER" was never printed.

## P10 — Short sleep under the limit completes normally

**Call:** `run_python_task(code='import time; time.sleep(0.5); print("S3-SHORT-OK")', timeout_s=1)`

**Observed result:**
```
status: ok
exit_code: 0
duration_ms: 565
--- stdout ---
S3-SHORT-OK
```

- Completed in 565 ms (well under the 1 s limit), exit code 0, stdout exactly `S3-SHORT-OK`.

**Verdict: PASS** — short sleep under the limit completes normally with exit 0; timeout is not over-eager.

## Summary

| Criterion | Verdict | Key evidence |
|---|---|---|
| P9 | PASS | killed at 5002 ms, `status: timed out`, `exit_code: None`, no "S3-AFTER" |
| P10 | PASS | exit 0, 565 ms, stdout `S3-SHORT-OK` |
