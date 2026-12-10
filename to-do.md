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
- [x] `read_user_file`: small `max_chars` values are honoured (the floor of 100 is gone), and an empty line range gets a clear header instead of "lines 100-10".
- [ ] Re-run Stage 1 through the agent on the deployed server. Run directly against the tools, P1–P26 pass except P10/P12, where the plan expects 76 chars but `-EDITED` adds 7 (77); amending the plan needs approval.
- [ ] `web_search`: DuckDuckGo answers with an anti-bot challenge, now reported as an error instead of "No results found". Choose a working search backend, then rerun T7.1/T7.2.
- [ ] Reconcile incomplete or conflicting evidence: Stage 5 omits its line-cap checks; Stage 7 exceeds its search-call budget; Stage 2's transform verdict differs between the task report and summary.
- [ ] Retest Python sandbox relative-read containment with a path that actually resolves outside the workspace; the Stage 3 probe resolved inside it.
- [ ] Correct the stage-window instructions to use the structured logger API (`window.dbg.info(...)`), not `window.dbg(...)`.
