# Stage 6 Plan — Stage Window (T6: show_in_window / stage_eval / read_stage_log)

Date: 2026-12-12 · Plan status: AWAITING USER OK
Master plan v2 reference: "Launch a small HTML scene from a workspace file; verify
`stage_eval` DOM/state access, `read_stage_log` capture, and clean window replacement."

## Scope
Verify the Stage window trio: file-based launch, live DOM/state evaluation,
log capture, and clean replacement of a running window.

## Test scene design
One small self-contained HTML file per scene, saved to `test_scratch/` first
(STAGE RULE: always file-first, never inline html except throwaways).
- **Scene A** (`test_scratch/stage6_sceneA.html`): a page with a button that
  increments a counter, sets `window.state = { clicks: N }`, and calls
  `window.dbg('click', N)` / logs to console. Also runs a `<canvas>` that draws
  a red square (for visual sanity) and a `#status` div.
- **Scene B** (`test_scratch/stage6_sceneB.html`): a minimal page with a unique
  marker element (`#scene-b-marker`) — used to prove window replacement.

## Tasks

### T6.1 — Launch from file
Call: `show_in_window({ file: "test_scratch/stage6_sceneA.html", title: "Stage6 A", width: 400, height: 300, clear_log: true })`.
Expect: window opens; inner viewport ~400×300.
PASS if launch succeeds and no error appears in stage.log.

### T6.2 — stage_eval: DOM + state access
Calls (via `stage_eval`):
1. `document.querySelector('#status')?.textContent` → expect non-error (may be empty string).
2. Click simulation: `document.querySelector('button').click(); return window.state` → expect `{ clicks: 1 }` (or equivalent counter object).
3. Canvas check: `const c=document.querySelector('canvas'); return c ? [c.width, c.height] : null` → expect non-null dimensions.
PASS if all three return sensible JSON and the click actually mutated state.

### T6.3 — read_stage_log capture
After T6.2 clicks, call `read_stage_log({ tail_lines: 20 })`.
Expect: the `window.dbg('click', ...)` entries (or console output) from Scene A
appear in the log.
PASS if at least one click-related entry is captured. (If the scene logs via
console only and that isn't captured, record what IS captured; dbg() capture
is the hard requirement.)

### T6.4 — Clean window replacement
Call: `show_in_window({ file: "test_scratch/stage6_sceneB.html", title: "Stage6 B", clear_log: true })`.
Then `stage_eval`: `return { marker: !!document.querySelector('#scene-b-marker'), oldState: typeof window.state }`.
Expect: Scene B loaded; old Scene A state (`window.state`) gone (fresh context).
PASS if marker exists AND old state is undefined.

### T6.5 — clear_log behavior
After T6.4's launch (which used `clear_log: true`), call `read_stage_log()`.
Expect: log does not contain pre-T6.4 entries (Scene A click entries gone).
PASS if Scene A entries absent.

## Pass/fail criteria (frozen)
- Stage PASS: T6.1–T6.5 all pass as written.
- Window fails to open, stage_eval cannot reach DOM/state, dbg() logging never
  appears in stage.log, or replacement leaves stale state → FAIL.
- No post-hoc relaxation without explicit user approval (Ground Rule 8).

## Execution model
Main chat runs this stage directly (not subchat): the Stage window is a shared
singleton resource owned by the main session; a subchat's show_in_window would
fight with the main chat's view. This is a documented deviation from Ground
Rule 3's default, justified by tool ownership. If user prefers strict
delegation, we can attempt it in a subchat instead — flag in reply.

## Cleanup
- Leave Scene B window open or close per user preference (no close tool exists;
  window can be replaced/overwritten later).
- Scratch files stay in `test_scratch/` (Ground Rule 6: no deletion without
  listing for confirmation).

## Reporting
- Findings → `test_reports/stage6_task6.md`.
- Update `test_progress.md` + `test_plan.md` Status Overview after verdict.
