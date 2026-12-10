# Fixes:
## HTML:
- [x] resizable explorer
- [x] use pink for reasoning blocks
### chat
- [ ] return errors to the main chat, so the llm can take action 

### environ
- [ ] named tasks (it's horribly dysfunctional as it is)
- [ ] named subchats

# more bloat:
## tools
- [ ] git tool: read only by default (clone, pull, bisect, grep, diff, status ), --full-git (all the rest)
## other 
- [ ] "octoRADo", use multiple API hosts.

## testing campaign follow-ups
- [ ] Re-run Stage 1 against the post-refactor plan: the current report covers different tests and does not establish P1–P26. Recheck small `max_chars`, UTF-8 byte counts, and multiline patch replacements.
- [ ] Diagnose why `web_search` returns no results for common queries, then rerun T7.1/T7.2 within the planned call budget.
- [ ] Reconcile incomplete or conflicting evidence: Stage 5 omits its line-cap checks; Stage 7 exceeds its search-call budget; Stage 2's transform verdict differs between the task report and summary.
- [ ] Retest Python sandbox relative-read containment with a path that actually resolves outside the workspace; the Stage 3 probe resolved inside it.
- [ ] Correct the stage-window instructions to use the structured logger API (`window.dbg.info(...)`), not `window.dbg(...)`.
