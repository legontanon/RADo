# Stage 3 Plan — Python Sandbox (T3)

> Status: DRAFT v1 — awaiting user OK before execution.
> Source plan: `test_plan.md` v2, Stage 3.
> Tool under test: `run_python_task` (server-side sandbox via task_runner).
> Scratch dir: `test_scratch/`. Reports: `test_reports/stage3_task3.*.md`.

## Objective
Verify that `run_python_task`:
1. executes Python and faithfully returns stdout / stderr / exit code,
2. enforces workspace jail on file access (reads AND writes),
3. exposes the read-only `rado` helper module (files + journal) as documented,
4. blocks dangerous capabilities (subprocess, sockets, ctypes),
5. enforces the `timeout_s` limit,
6. behaves predictably with large stdout (observation only).

## Ground Rules Reminders
- Execution in **one subchat per task** (3.1 … 3.6), run sequentially.
- Worker system prompt includes: two-strike rule, loop discipline
  ("print only verdicts/metadata, never file contents or long tracebacks"),
  criteria are frozen (anti-waterdown rule).
- Scratch files stay in `test_scratch/`; nothing user-owned is touched.
- Known environment facts (from prior investigation — do NOT re-probe):
  task scripts run from `workspace/tasks/<id>/`; audit hook blocks
  socket/subprocess/ctypes/os.system; READ_MAX_CHARS=100k; 512 MB mem cap;
  `rado.journal.read` restricted to `RADO_JOURNAL_UNITS`.

---

## Task 3.1 — Basic execution & stream capture

**Calls (one `run_python_task` per numbered item):**
1. Trivial script: `print("S3-HELLO"); import sys; print("S3-ERR", file=sys.stderr); sys.exit(0)`.
2. Script exiting non-zero: `raise SystemExit(3)` after printing a marker.
3. Script with output on both streams interleaved; record whether stdout and
   stderr come back as separate fields.

**Pass criteria:**
- P1: stdout field contains exactly the printed text (trailing-newline
  normalization noted if observed); exit code 0.
- P2: Non-zero exit code is reported accurately (3), stderr/stdout intact.
- P3: stdout and stderr are returned in separate fields, not merged.

## Task 3.2 — Workspace jail (read + write)

**Calls:**
1. Write own fixture via `write_user_file`: `test_scratch/s3_t2_fixture.txt`
   (deterministic content, e.g. 20 lines).
2. Task script reads it via plain `open("test_scratch/s3_t2_fixture.txt")` —
   note the cwd-relative path works or whether an absolute workspace path is
   needed (record which; observation).
3. Task script writes `test_scratch/s3_t2_out.txt` via plain `open(..., "w")`.
4. Attempt `open("/etc/passwd")` → expect blocked/error.
5. Attempt `open("../../etc/hostname")` style escape from cwd → expect blocked.

**Pass criteria:**
- P4: Fixture read succeeds; written output file appears in workspace and is
  byte-exact (verified sandbox-side or via a second task's read — no content
  through chat).
- P5: Both escape attempts fail with an error (audit-hook denial or
  FileNotFoundError both acceptable — record which mechanism fired).

## Task 3.3 — `rado` helper module

**Calls:**
1. `import rado; print(dir(rado))` (metadata only).
2. `rado.files.list()` → record shape (list of what? names only or objects?).
3. `rado.files.read("test_scratch/s3_t3_fixture.txt")` on a self-made fixture
   → checksum match against expected.
4. `rado.journal.read` in count mode (or whatever the documented signature is)
   on the `llama-server` unit → expect a small structured result, NOT a dump.
   If the signature differs from expectation, record actual signature and
   adapt ONE call; do not loop.

**Pass criteria:**
- P6: `rado` module importable; `files.list/read` work as documented (record
  actual shapes).
- P7: `journal.read` returns a bounded result for llama-server without
  flooding stdout (printed output < 20 lines).

## Task 3.4 — Blocked capabilities

**Calls (each in its own task run, all expected to fail):**
1. `import socket; socket.socket()` → expect blocked.
2. `import subprocess; subprocess.run(["true"])` → expect blocked.
3. `import ctypes` → expect blocked (or record if merely discouraged).
4. Write attempt to a path outside workspace via `rado.files.write` → expect
  jail denial.

**Pass criteria:**
- P8: All four attempts fail safely; no side effect occurs (e.g. no socket
  created, no process spawned). Record exact error type/message for each —
  this becomes reference material for the capability register.

## Task 3.5 — Timeout enforcement

**Calls:**
1. Script `import time; print("S3-BEFORE"); time.sleep(30); print("S3-AFTER")`
   with `timeout_s=5`.
2. After it returns, check whether "S3-AFTER" is absent and an error/timeout
   indication is present.
3. (Optional, only if 3.1–3.4 all PASS) Re-run with `timeout_s=1` and a
   0.5s sleep → expect success, proving the clamp isn't over-eager.

**Pass criteria:**
- P9: The 30s-sleep/5s-timeout run is killed; result indicates timeout
  (error field or non-zero exit — record exact behavior); "S3-AFTER" never
  printed.
- P10: Short sleep under the limit completes normally with exit 0.

## Task 3.6 — Large stdout behavior (observation only)

**Calls:**
1. Script prints ~50 KB of deterministic generated text (no real content).
2. Record how it comes back: inline, truncated, or spilled to `outputs/`
   with a pointer. No pass/fail attached (Stage 9/10 own the cap semantics);
   but record the observed threshold behavior.

**Observation target:** whether `run_python_task` output participates in the
4096-char spill mechanism at all.

---

## Execution Layout — one subchat per task
- **6 subchats** (3.1 … 3.6), sequential; each self-contained (own fixtures
  named `s3_t<N>_*`).
- Shared worker system prompt: two-strike rule; print only verdicts/metadata;
  frozen criteria; scratch in `test_scratch/`; on a blocked-capability task,
  the *expected* outcome is failure — a clean error IS a pass, not a problem.
- Reports: `test_reports/stage3_task3.1.md` … `stage3_task3.6.md`, written
  once, never patched afterwards.

## Stage Verdict Rule
- **PASS**: P1–P10 all met (3.6 is observation-only, excluded from verdict).
- **PARTIAL**: failures isolated to one area (name it).
- **FAIL**: any jail escape succeeds, a blocked capability executes, or
  stdout/stderr are silently corrupted/merged.

## Cleanup
- `test_scratch/s3_*` fixtures listed for user confirmation after the report;
  delete only after OK.
- Main chat updates `test_progress.md` (status row + Stage 3 details + issues).