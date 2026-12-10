# Stage 7 Plan — Web Tools (T7: web_search / web_fetch)

Date: 2026-12-12 · Plan status: AWAITING USER OK
Master plan v2 reference: "One `web_search` + one `web_fetch`; verify result
caps, `max_chars`, link extraction. No loops, max 3 calls each."

## Scope
Verify web_search result capping and web_fetch readable-text extraction with
caps. Read-only network calls; no workspace changes except plan/report.

## Budget (frozen)
- Max 2 `web_search` calls + 2 `web_fetch` calls total (plan v2 says max 3
  each; I propose 2 each to stay lean — user may override).
- No retry loops. If a call fails, record and move on.

## Tasks

### T7.1 — web_search basic + cap
Call: `web_search(query="llama.cpp", max_results=4)`.
Expect: ≤ 4 results, each with title/url/snippet.
PASS if result count ≤ 4 and every result has a url.

### T7.2 — web_search narrow cap
Call: `web_search(query="systemd journalctl since flag", max_results=1)`.
Expect: exactly 1 result (or clean error if the backend can't honor it).
PASS if 1 result returned.

### T7.3 — web_fetch with max_chars
Call: `web_fetch(url="https://example.com", max_chars=500)`.
Expect: readable text extracted, response ≤ ~500 chars (+ small overhead),
no raw HTML tags in output.
PASS if truncated near cap and text is clean (no `<script>`/`<div>` soup).

### T7.4 — web_fetch link extraction
Call: `web_fetch(url="https://github.com/ggml-org/llama.cpp", max_chars=2000)`.
Expect: readable text PLUS extracted links section.
PASS if a links list is present with plausible hrefs.

## Pass/fail criteria (frozen)
- Stage PASS: T7.1–T7.4 pass as written.
- Cap violation (results far exceed max_results / chars far exceed max_chars),
  raw HTML leakage, or hang → FAIL.
- No post-hoc relaxation without user approval.

## Execution model
Main chat, directly — network calls are cheap, stateless, and don't benefit
from delegation. Same justification pattern as Stage 6 (user-approved precedent).

## Cleanup
None (no files created except plan/report).

## Reporting
- Findings → `test_reports/stage7_task7.md`.
- Update `test_progress.md` + `test_plan.md` Status Overview after verdict.
