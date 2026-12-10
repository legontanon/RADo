# Stage 4 Plan — Memory Hygiene (T4)

Master plan: `test_plan.md` v2. Scope per plan: *"Write/read/delete `test_*` keys;
confirm persistence across sessions; verify no collision with production keys."*

**Status: DRAFT — awaiting user OK before any execution.**

## Tools under test
`save_memory`, `get_memory` (key + full), `delete_memory`.
Storage backend: persistent JSON object in localStorage (per tool description).

## Baseline (already captured, read-only)
Full `get_memory` snapshot taken 2026-12 before this plan. Findings:
- **25 production keys** exist; **none** start with `test_`.
- One key holds a non-string value: `llama_props` (object).
- ⚠️ **Name-collision warning:** memory key `stage4_progress` exists and refers to
  an OLD "Stage 4 = tasks.py/task_runner" campaign. It is unrelated to plan-v2
  Stage 4 (memory hygiene). We must NOT touch it; this plan uses only
  `test_s4_*` keys.

## Test keys (all `test_`-prefixed, per ground rule 7)
| Key | Purpose |
|-----|---------|
| `test_s4_a` | basic write/read roundtrip (string) |
| `test_s4_b` | update-in-place semantics |
| `test_s4_c` | delete + re-read after delete |
| `test_s4_d` | persistence across sessions (left alive, user-assisted check) |

## Tasks

### 4.1 — Write/read roundtrip & key hygiene (subchat)
Calls:
1. `save_memory(key="test_s4_a", value="s4-roundtrip-v1")`
2. `get_memory(key="test_s4_a")` → expect exact string `"s4-roundtrip-v1"`
3. `get_memory()` (full) → verify `test_s4_a` present; count keys; verify all 25
   production keys from baseline still present and byte-identical (compare key
   names + a checksum of values, e.g. via subchat-side diff notes — subchat does
   NOT have get_memory tool access? **see open question Q1**).

Pass criteria:
- **P1**: `get_memory(key="test_s4_a")` returns exactly the saved string.
- **P2**: full read contains `test_s4_a` alongside all pre-existing keys (no key lost).
- **P3**: no key outside the `test_*` set was created, modified, or deleted by this stage.

### 4.2 — Update semantics (subchat)
Calls:
1. `save_memory(key="test_s4_b", value="v1")`
2. `get_memory(key="test_s4_b")` → `"v1"`
3. `save_memory(key="test_s4_b", value="v2")` (same key again)
4. `get_memory(key="test_s4_b")` → `"v2"`

Pass criteria:
- **P4**: re-saving an existing key replaces the value (no duplicate entries, no error).
- **P5**: total key count unchanged between steps 1 and 4 (update ≠ create-new).

### 4.3 — Delete semantics (subchat)
Calls:
1. `save_memory(key="test_s4_c", value="to-be-deleted")`
2. `delete_memory(key="test_s4_c")`
3. `get_memory(key="test_s4_c")` → expect key absent (null/missing/error — record actual behavior)
4. `get_memory()` full → confirm `test_s4_c` gone, all other keys intact.
5. Bonus probe: `delete_memory(key="test_s4_nonexistent")` → record behavior (error vs silent OK).

Pass criteria:
- **P6**: after delete, key is not returned by either targeted or full read.
- **P7**: deleting a nonexistent key produces a clear, non-crashing response (recorded, not pass/fail-critical).
- **P8**: no production key affected (same check as P3).

### 4.4 — Persistence across sessions (user-assisted)
1. Subchat writes `test_s4_d = "persist-check-<timestamp>"` and leaves it alive.
2. Main chat records the expected value in `test_progress.md`.
3. **User** starts a new chat session and asks the agent to
   `get_memory(key="test_s4_d")` → must return the exact value.
4. After confirmation, cleanup: delete `test_s4_d` (listed for user confirmation first, per rule 6).

Pass criteria:
- **P9**: value survives across sessions (new session reads identical string).
- **P10**: cleanup deletes only `test_s4_*` keys; final full read shows zero `test_*` keys and all production keys intact.

### 4.5 — Type roundtrip probe (observation only)
Save a JSON-ish string under `test_s4_e`, read it back, record whether values are
stored verbatim as strings or coerced. Observation only — no pass/fail.
(We do NOT test saving objects: tool contract says JSON key-value store, and the
existing `llama_props` object was written by server code, not necessarily via this tool.)

## Execution model
- Tasks 4.1–4.3 in **one subchat** (they are tiny and share state ordering);
  4.4 requires the user; 4.5 folded into the same subchat.
- Subchat writes ONE report `test_reports/stage4_task4.md` (write once, never patch —
  lesson from Stage 2), then STOPs.
- Main chat updates `test_progress.md` after reading the report.

## Cleanup plan (user confirmation required before execution)
Delete after verdict: `test_s4_a/b/c/e` (if any survive) and `test_s4_d` post-P9.
Final verification: full `get_memory` shows zero `test_*` keys.

## Open questions for the user
- **Q1**: Subchats may not have memory tools in their registry. If so, fallback:
  main chat performs the memory calls itself (small outputs, ~15 calls total) and
  the subchat only drafts the report from a transcript file I hand it. OK?
- **Q2**: For P9 (cross-session persistence), do you want to open a throwaway chat
  now, or defer that check to the end of the campaign and mark 4.4 ⏸️?

## Verdict rubric
All of P1–P9 met → ✅ PASS. Any core criterion (P1–P6, P8–P9) failed → ❌ FAIL with
evidence. P7/4.5 are observations. Criteria may not be relaxed post-hoc (rule 8).