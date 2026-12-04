---
name: shipguard-gate
description: Deterministic pre-deploy release-readiness audit skill combining Jira blockers, Confluence runbooks, ADRs, and incident postmortems.
---

# ShipGuard Release-Readiness Playbook

Follow this exact three-step protocol whenever evaluating whether a Jira change is safe to ship:

1. **Inspect Live Issue Context:** Call `evaluate-issue-readiness` with the exact Jira issue key (e.g., `SHIP-1`). Never guess blocker status, priority, or runbook coverage.
2. **Surface Unlinked Institutional Knowledge:** If `runbookCount` is `0` or the issue touches `payments`, `auth`, `billing`, or `security-sensitive` components, call `find-related-runbooks` using the issue key or service keywords to uncover unlinked Confluence runbooks, ADRs, and historical postmortems.
3. **Deliver an Actionable Gate Decision:** Present:
   - Verdict (`SHIP`, `HOLD`, or `BLOCK`) and numerical score (`0-100`)
   - Hard blockers (open `Blocks` issues, open P0/P1 incidents, missing rollback plan)
   - Matched Confluence runbooks/ADRs/postmortems with exact titles
   - Ordered remediation checklist to turn `BLOCK`/`HOLD` into `SHIP`.
