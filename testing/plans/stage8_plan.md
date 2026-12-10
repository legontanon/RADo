# Stage 8 Plan — Memory store (T4: save_memory / get_memory / delete_memory)

Date drafted: 2026-12-13 · Status: DRAFT — awaiting user OK

## Scope
Verify the persistent JSON memory: write/read/update/delete semantics, value
types, hygiene (test_* keys only), cross-session persistence, and error
handling. No production keys are touched; every key created is `test_s8_*`.

## Known constraints going in
- Full `get_memory` (no key) dumps the ENTIRE memory object into context —
  huge. **Rule for this stage: only use `get_memory(key=...)` reads.**
- Memory is global/shared across all chats (Stage 10 finding) → collision
  risk is why we namespace everything `test_s8_`.
- Execution: main chat (memory tools are session-adjacent and calls are tiny),
  except P7 which uses one subchat to prove cross-session persistence.

## Test cases

| # | Test | Calls | Expected | Pass criterion |
|---|------|-------|----------|----------------|
| P1 | Basic write/read | save `test_s8_basic` = "hello-s8"; get by key | exact round-trip | get returns the exact string |
| P2 | Overwrite semantics | save same key with new value; get | value replaced, no duplication | get returns only the new value |
| P3 | Non-string values | save `test_s8_obj` = JSON-ish value (nested dict / number / list if accepted); get | either stored faithfully or rejected with a clear error | round-trip exact OR clean error message (both count as defined behavior; record which) |
| P4 | Unicode & size | save `test_s8_big` ≈ 3–4 KB string incl. emoji/accents; get | full value survives | byte-identical round-trip (compare lengths + hash computed in-context cheaply, or eyeball length metadata) |
| P5 | Delete + confirm absence | delete `test_s8_basic`; get by key | key gone | get returns not-found/null, not stale data |
| P6 | Delete nonexistent | delete `test_s8_never_existed` | defined behavior | either clean error or silent success — recorded, no crash |
| P7 | Cross-session persistence | spawn ONE subchat: "call get_memory(key='test_s8_basic2'), report the value, then STOP" (main chat saves `test_s8_basic2` first) | subchat reads the key written by main chat | subchat reports exact value; proves shared store across sessions |
| P8 | Hygiene audit | after tests: delete all `test_s8_*` keys; verify none remain via targeted gets | clean store | all deletes succeed; no test keys left |

## Cleanup
- Delete every `test_s8_*` key at the end (P8).
- Scratch report → `test_reports/stage8_task8.md`.
- No workspace files to delete besides the report (plan stays).

## Risks / notes
- P4 large value: 4 KB is fine for context; do NOT test megabyte values.
- If any call errors, one retry with identical input max, then STOP and record
  (loop discipline).
- Verdict rule: anti-waterdown — criteria above are fixed; a failed criterion
  = FAIL, no relaxation without user approval.

## Verdict template
PASS = P1–P8 all meet criteria (P3/P6 allow either defined behavior).
PARTIAL = defined behavior found but with caveats worth logging.
FAIL = any criterion unmet with no defined-behavior excuse.