# RADo Tool Set — Test Plan (v2, 2026-12-09)

> Rebuilt after v1 was lost in a cleanup incident. This file is the master plan.
> **BACKUP POLICY: back up this file after every meaningful edit.**

## Purpose
Systematically verify every tool in the RADo toolset works correctly under normal
conditions, edge cases, and the new guardrails (output caps, spill-to-outputs/,
DRY=5, subchat delegation).

## Ground Rules (MANDATORY)

1. **One stage at a time.** Never start stage N+1 until stage N is reported in
   `test_progress.md` as PASS / PARTIAL / FAIL with evidence.
2. **Detailed plan per stage first.** Before executing a stage, write
   `test_plans/stageN_plan.md` containing: exact tool calls to make, expected
   results, pass/fail criteria, and cleanup steps. Show it to the user, get OK.
3. **Execute each task in a subchat** (`create_chat`), one task per subchat where
   practical. The main chat only: writes the stage plan, spawns subchats, reads
   their reports, updates `test_progress.md`. Main chat context stays small.
4. **Subchat reports**: every subchat must end by writing its findings to
   `test_reports/stageN_taskM.md` (what was tested, exact calls, results, verdict).
5. **Loop discipline**: one failed call with identical input → STOP and report.
   Oversized output → follow the `outputs/` file pointer, never re-request.
6. **Deletion discipline**: nothing is deleted during testing without listing it
   for user confirmation first. Test scratch files go in `test_scratch/`.
7. **No real-world side effects**: tests must not touch memory keys other than
   `test_*`-prefixed ones, must not delete user files, must not spam the web.
8. **Assertion integrity (anti-waterdown rule)**: pass/fail criteria are written
   in the stage plan BEFORE execution and may not be relaxed after the fact.
   If a test fails, the verdict is FAIL — never edit the criterion to make it
   pass. Any proposed criterion change requires explicit user approval, logged
   in test_progress.md with justification.

## Tool Inventory Under Test

| # | Tool | Core risk area |
|---|------|----------------|
| T1 | read_user_file / write_user_file / patch / append / sed / rename / delete / backup | pagination, caps, exact-match edits |
| T2 | execute_js (fs sandbox) | fs API, large-file transform without context bloat |
| T3 | run_python_task | sandbox isolation, `rado` journal helper, timeouts |
| T4 | save_memory / get_memory / delete_memory | persistence, key hygiene |
| T5 | sysjournal_read | count mode, grep, priority filters |
| T6 | show_in_window / stage_eval / read_stage_log | Stage window lifecycle, live eval, logging |
| T7 | web_search / web_fetch | result caps, max_chars, link extraction |
| T8 | create_chat / send_to_chat / list_chats / read_chat | delegation, context isolation, reporting |
| T9 | Output caps & spill-to-outputs/ (cross-cutting) | 4096-char cap, pointer handling |

## Stages

### Stage 1 — File ops basics (T1)
Create/read/patch/append a scratch file; verify pagination metadata
(total_lines/total_chars), sed dry-run vs apply, backup creation.

### Stage 2 — JS sandbox fs bridge (T2)
Use `execute_js` to read, transform, split and write files without piping
content through chat context. Verify `fs.list()` shape, transform-in-place,
backup/restore.

### Stage 3 — Python sandbox (T3)
Run a script that reads a workspace file and uses the `rado` journal helper
(count mode). Verify timeout behavior and stdout capture.

### Stage 4 — Memory hygiene (T4)
Write/read/delete `test_*` keys; confirm persistence across sessions; verify
no collision with production keys.

### Stage 5 — Journal reader (T5)
Health-check llama-server unit via `mode=count`, then a targeted `grep` query
(e.g. errors in last 24h). Verify line caps.

### Stage 6 — Stage window (T6)
Launch a small HTML scene from a workspace file; verify `stage_eval` DOM/state
access, `read_stage_log` capture, and clean window replacement.

### Stage 7 — Web tools (T7)
One `web_search` + one `web_fetch` with caps set low; verify truncation metadata
and link extraction. No loops, max 2 calls each.

### Stage 8 — Subchat delegation (T8)
Spawn a subchat with a trivial self-contained task; verify it runs, writes its
report file, and that main chat can read it via `read_chat` and `list_chats`.
(This stage dogfoods the process this plan mandates.)

### Stage 9 — Output cap & spill behavior (T9)
Deliberately trigger an oversized tool output; verify it spills to `outputs/`,
that the pointer file is readable via pagination, and that no retry loop occurs.

### Stage 10 — Middleman failure modes (firsthand-trauma stage)
Target the infrastructure itself, using known incident history as test seeds:
- **10a Output-cap spill**: trigger outputs > 4096 chars from multiple tools;
  verify spill to `outputs/`, pointer metadata accuracy, and that the pointer
  file is fully readable via pagination (byte-exact vs original).
- **10b Context pruning behavior**: verify that when tool results are pruned
  ("pruned to preserve context budget"), a well-behaved agent detects the loss
  and re-reads from the source file instead of blind-retrying. (Incident:
  2026-12-09 25-turn loop caused by invisible pruned results.)
- **10c Turn-cap handoff**: run a subchat with a deliberately long task and a
  low `max_turns`; verify the handoff message is informative and the task can
  be resumed from `test_reports/` state rather than restarted blind.
- **10d Compaction survival**: write a checkpoint to memory + workspace, then
  (user-assisted) trigger compaction; verify the agent can reconstruct task
  state from memory/files alone. Requires user cooperation — mark ⏸️ if not
  testable in-session.
- **10e Journal read under load**: `sysjournal_read` on the ~23k-entry llama-server
  unit; verify count mode returns instantly and grep never times out.

### Stage 11 — Integration & regression
Re-run the 3 most failure-prone checks (from stages 1–10) in one subchat under
realistic mixed usage; produce final summary report.

## Reporting Format (test_progress.md)

Each stage gets a row: status, date, subchat id(s), report file(s), notes.
Detailed evidence lives in `test_reports/`, not in the progress file.

## Status Overview

| Stage | Topic | Status | Report |
|-------|-------|--------|--------|
| 1 | File ops basics | NOT STARTED | — |
| 2 | JS sandbox fs | NOT STARTED | — |
| 3 | Python sandbox | NOT STARTED | — |
| 4 | Memory hygiene | NOT STARTED | — |
| 5 | Journal reader | PASS (2026-12-10) | `test_reports/stage5_task5.md` | — |
| 6 | Stage window | PASS (main chat) | test_reports/stage6_task6.md |
| 7 | Web tools | NOT STARTED | — |
| 8 | Subchat delegation | NOT STARTED | — |
| 9 | Output caps/spill (quick checks) | NOT STARTED | — |
| 10 | Middleman failure modes | NOT STARTED | — |
| 11 | Integration & regression | NOT STARTED | — |

Note: Stage 9 keeps the basic spill mechanics; Stage 10 goes deep on
infrastructure failure modes with byte-exact and behavioral assertions.