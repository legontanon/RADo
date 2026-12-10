# Stage 5 Plan — Journal Reader (T5: sysjournal_read)

Date: 2026-12-10 · Plan status: AWAITING USER OK
Note: `test_progress.md` uses an older numbering scheme (its "Stage 5" = web tools).
This plan follows **test_plan.md v2**, where Stage 5 = Journal reader.

## Scope
Verify `sysjournal_read` (read-only systemd user journal access):
count mode, grep filtering, priority filters, `since` parsing, line caps,
and error handling for invalid units.

## Preconditions / discovery
- P0. `get_llama_props` (cheap) to confirm llama-server is the configured unit
  name. Also note: stage-10e history mentions a ~23k-entry llama-server unit.

## Tasks (all read-only; no cleanup needed)

### T5.1 — Count-mode health check
Call: `sysjournal_read(mode="count")` (default unit).
Expect: `total` count, `by_unit` breakdown, 5-line sample. Must return quickly
(< ~2 s). PASS if all three fields present and total > 0.

### T5.2 — Targeted grep query (errors, last 24h)
Call: `sysjournal_read(since="24 hours ago", grep="error|fail|oom|cuda",
ignore_case=true, priority="warning", lines=50, mode="lines")`.
Expect: only matching lines returned; each line ≤ 200 chars (grep truncation).
PASS if every returned line matches the regex and none exceeds the cap.
(Zero matches is still PASS — it proves filtering ran; record the count.)

### T5.3 — Line caps
a) `lines=2000` (documented max) on a busy window → returned lines ≤ 2000.
b) `lines=5000` (out of range, doc says 1–2000) → expect clean error OR
   clamp to 2000; either is acceptable, must not crash/hang. Record which.
c) `lines=1` → exactly 1 line.

### T5.4 — Invalid unit handling
Call: `sysjournal_read(unit="definitely_not_a_unit")`.
Expect: clean error message, ideally listing valid units. No traceback, no hang.

### T5.5 — Filter combination sanity
Call: `since="7 days ago", priority="err"` (err-and-above only).
PASS if returned lines correspond to high-severity entries (spot-check that
routine info spam like llama.cpp timing lines is absent).

## Pass/fail criteria (frozen — anti-waterdown rule)
- Stage PASS: T5.1–T5.5 all pass as written above.
- Any crash, hang, unfiltered leakage in T5.2, or cap violation → FAIL.
- Criteria may not be relaxed post-hoc; changes need explicit user approval.

## Execution model
Per Ground Rule 3, tasks run in a subchat. However, per the Stage 4 lesson
(worker sessions garbled memory ops), this stage is read-only and low-risk;
single subchat with strict one-shot instructions is fine. If the subchat
misbehaves, main chat redoes calls (Q1 fallback).

## Reporting
- Findings → `test_reports/stage5_task5.md` (calls, results, verdicts per task).
- Update `test_progress.md` row + Status Overview in test_plan.md after verdict.

## Cleanup
None — all calls are read-only. No files created except plan/report.
