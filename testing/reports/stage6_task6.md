# Stage 6 Report — Stage Window (T6)

Date: 2026-12-12 · Executed in main chat (approved deviation from Ground Rule 3,
because the Stage window is a main-session-owned singleton resource).
Plan: `test_plans/stage6_plan.md` · Scenes: `test_scratch/stage6_sceneA.html`, `stage6_sceneB.html`

## Results

### T6.1 — Launch from file: PASS
`show_in_window({file: "test_scratch/stage6_sceneA.html", width: 400, height: 300, clear_log: true})`
→ Run #1 opened, inner viewport 402×301 (≈ requested 400×300; small chrome delta).
No errors in stage.log.

### T6.2 — stage_eval DOM/state access: PASS
Single eval doing DOM query + 2 button clicks + canvas check returned:
```json
{"statusText":"clicked 2","state":{"clicks":2},"canvas":[120,80]}
```
- `#status` div readable and updated by click handler ✓
- `window.state.clicks` mutated 0→2 via synthetic clicks ✓
- Canvas present with expected dimensions ✓

### T6.3 — read_stage_log capture: PASS (with documentation correction)
**Finding:** `window.dbg` is NOT a function — it's a structured logger object
(`Reflect.ownKeys` → `[Symbol(Symbol.toStringTag), trace, error, debug, domain,
warn, info]`). The system prompt's "`window.dbg(...)` logs to stage.log" is
inaccurate; correct usage is `window.dbg.info(...)`, `.debug()`, `.warn()`,
`.error()`, `.trace()`, `.domain(name, msg)`.

- First run: scene called `window.dbg('click', n)` → TypeError inside click
  handler (state still incremented first; log showed only the iframe error).
- Scene A patched to use `dbg.info()`; rerun (Run #2): log captured
  `[stage:info] click 1`, `[stage:info] click 2`, `[console:info] click 2 object`.
- Probes confirmed `.info()` and `.domain()` both land in stage.log.

Verdict: dbg capture works via the structured API → PASS; prompt wording issue
recorded for the maintainer.

### T6.4 — Clean window replacement: PASS
Launched Scene B (Run #3, clear_log: true), then eval:
```json
{"marker":true,"markerText":"SCENE_B_MARKER_42","oldState":"undefined","title":"Stage6 Scene B"}
```
Scene B loaded; Scene A's `window.state` gone (fresh context). ✓

### T6.5 — clear_log behavior: PASS
After Run #3 launch with `clear_log: true`, `read_stage_log()` returned only:
```
[06:03:15.609] [stage:info] --- Run #3: Stage6 B (402x300) ---
[06:03:15.617] [console:info] scene B loaded
```
All Scene A entries (clicks, TypeErrors, run banner) absent. ✓

## Stage verdict: PASS (5/5)

## Issues / follow-ups
1. **System prompt inaccuracy**: `window.dbg` is a structured logger object, not
   a callable function. Suggest updating the STAGE RULE wording.
2. Minor: viewport reported 402×301 for requested 400×300 (±2 px; likely
   scrollbar/border rounding — cosmetic, not a fail).

## Cleanup
Scratch files retained in `test_scratch/` per Ground Rule 6 (no deletion without
listing + confirmation). Scene B window left open.
