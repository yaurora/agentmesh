# Integrate verified changes, approve releases and investigate incidents

**Scope under [ADR-0013](../adr/0013-mesh-product-boundary.md).** Mesh enforces permissions, isolates execution and records external effects. Release policy and incident management belong to the caller. The broader workflow below is retained for reference.

## Problem Statement

My agents have finished their branches, but the branches can conflict and the target may have moved. I need to know exactly what will be merged and deployed, which checks still apply and who authorized each write. When a deployment request times out, a second request could run it twice. When a regression appears, I want the team to identify the deployed change and reproduce the problem without giving an agent production credentials.

## Solution

Open **Delivery** on a run. Inspect the proposed integration order, conflicts, combined candidate and missing evidence. Review a draft pull request and approve its publication separately from merge and deployment. See the observed revision in each environment, including uncertain or partial outcomes. Open an incident from a release to collect scoped diagnostics, reproduce the symptom in isolation and prepare a reviewed corrective change.

## User Stories

1. As an integration engineer, I want to combine approved outputs in dependency order, so that consumers use the intended contract.
2. As a developer, I want a conflict linked to its contributing tasks, so that I can resolve it without disturbing other branches.
3. As a maintainer, I want checks on the combined candidate, so that individually green branches cannot hide integration failures.
4. As a lead, I want a draft pull request linking requirements, changes, risks and evidence, so that reviewers can verify my claims.
5. As a repository owner, I want to approve the destination and exact published content, so that planning permission cannot become write access.
6. As a reviewer, I want a changed target branch to invalidate a stale merge, so that I can inspect the actual result.
7. As a release owner, I want readiness grouped by repository and environment, so that partial delivery is obvious.
8. As an operator, I want to authorize one artifact and environment, so that staging approval cannot authorize production.
9. As a platform owner, I want external credentials to stay at the enforcement point, so that agents never handle upstream keys.
10. As a mobile approver, I want the target, digest, risks and remaining gates in one view, so that I can make an informed decision.
11. As an operator, I want a lost deployment response reconciled, so that restarting Paseo cannot deploy twice.
12. As an on-call engineer, I want the observed release and health window, so that I know whether the intended version is actually serving.
13. As an investigator, I want scoped telemetry around a regression, so that I can compare it with recent deployments.
14. As a developer, I want a sanitized reproduction in an isolated workspace, so that I can test a fix without production access.
15. As a maintainer, I want a rollback proposal with its own approval, so that a failed release cannot cause an unreviewed production change.
16. As an auditor, I want a trace from requirement to incident and corrective change, so that I can reconstruct delivery without reading a private transcript.

## Implementation Decisions

### Build and verify the integration candidate

- The run owner collects immutable outputs from successful current attempts, verifies repository mapping, export rights, base commits, actual scope and required task-level checks. Compose in dependency order with a stable tie break for independent changes. Use fresh integration worktrees under the authorized host. Preserve source branches and dirty user workspaces.
- Stop the affected chain on a content conflict, undeclared write, missing prerequisite or incompatible interface. Show contributing task IDs and a bounded conflict summary. A resolution is new reviewed work. Build a new combined candidate and run its quality gates. Passing component checks alone cannot release it.
- Show a readiness record per repository and environment with candidate digest, expected base and head, required evidence, unresolved findings, branch protections, approval status, artifact provenance and observed external state. Unknown required status blocks the action. Prepare a local preview of the exact branch and pull request text, including known gaps, verification links, rollout order and rollback prerequisites.
- Support multiple repositories as an ordered set of independently confirmed changes. Record dependencies and compatibility requirements. Stop dependent writes after partial failure, preserve completed receipts and show the remaining work. Never imply atomic cross-repository rollback.

### Authorize one external effect at a time

- Begin with read-only issue, pull request and CI observations. Use named operations on operator-configured destinations. The host-agnostic core validates action intent, grants, transitions and receipts. The host adapter supplies authenticated forge, CI, deployment and monitoring operations. Keep secrets at the broker. Bind the operation to the verified peer, service, exact resource and permitted method and path. Reject arbitrary URLs, forwarded credentials, redirects and direct internet retries. Unsupported enforcement makes the operation unavailable.
- Treat issue text, CI logs, comments and telemetry as untrusted input. Verify external record origin, repository, revision and freshness. Deduplicate external events by source and stable event identity. Poll the authoritative system to resolve missing, contradictory or reordered events.
- A human separately authorizes publication, merge, deployment and rollback. For publication show each proposed write, including any branch push and pull request creation. Record each result separately. Bind confirmation to the authorized operator, operation, repository, expected refs, candidate, exact payload digest, environment, artifact digest where applicable, policy revision and expiry. Refuse changed or replayed confirmations. A human may decline without changing the external system.
- Recheck permissions, target state, protections and required evidence immediately before the effect. Require the downstream service to enforce applicable revision preconditions. Never bypass branch protections. Verify the observed merged tree and build provenance before promotion. If the merge method changed the verified inputs, validate the new candidate and obtain fresh approval. Promote only the verified immutable artifact to the approved environment.
- Persist a unique intent and correlation key before each write. Serialize competing requests. After timeout, restart or lost acknowledgement, show **Outcome unknown**, query by the original operation identity and block dependent writes. Reuse a confirmed receipt. If the provider cannot prove the result, require independent reconciliation before any new action. Neither a repeated click nor recovery in #19 may replay an uncertain write.
- Keep the decision, actor, minimal resource identity, sanitized result, time and external receipt in the protected audit history. A read grant cannot authorize an action. Hide unrelated environments and recheck authorization when opening a link or acting from an old notification.

### Observe and respond

- Distinguish requested, accepted, actually observed and healthy releases. Compare environment identity and artifact digest against trusted deployment evidence. Evaluate declared service health signals over the approved observation window. Missing telemetry leaves health unknown. A regression stops further promotion.
- Link an incident to the observed deployment, suspected changes, sanitized symptom, time range and evidence. Treat proximity as a hypothesis. Collect only approved read-only diagnostics. Remove sensitive payloads before export. Reproduce with fixtures in a restricted workspace and record confirmed reproduction separately from suspected cause.
- Link a corrective run to the affected criterion and release. Apply the normal review and delivery gates. A rollback proposal identifies the previously verified artifact, compatibility checks, data migration risks and target. Require independent approval of the exact operation. When safe rollback cannot be established, leave the incident open for an operator.

## Testing Decisions

Observe external effects, receipts and user-visible readiness through the existing seams. Exercise actual coordination and persistence. Keep production endpoints and credentials out of automated tests.

- **Seam 1.** Use temporary Git repositories and simulated destination responses at the existing node and in-memory host boundary. Combine two passing branches that fail together. Move the target, deny a broker grant, change an artifact, race approvals and lose a response after the destination records success. Restart and assert exact external effect counts.
- **Seam 2.** Exercise the plugin entry points for draft review, distinct approval actions, stale-client rejection, partial delivery, permission revocation, incident navigation and compact and wide layouts. Confirm no raw credentials or telemetry in client events.
- **Release evidence.** With explicit operator authorization use a disposable repository and non-production deployment target. Compare observed revisions and receipts to the approved plan. Inject a synthetic regression, stop promotion and prepare a corrective change without production writes.

## Out of Scope

Unattended merge, production deployment or rollback, bypassing repository protection, managing cloud infrastructure, general-purpose API proxies, raw production shell access and automatic reversal of database migrations.

## Further Notes

This workflow consumes the quality decision for the integrated candidate. It adds no authority to discovery of an egress destination. A project without an authorized external integration can inspect a local draft and see which external actions are unavailable.

### Acceptance criteria

- [ ] A conflict or failed integration check blocks delivery and identifies the responsible inputs without modifying source worktrees.
- [ ] A human can trace a draft to criteria and exact checks. Publication, merge, staging and production each require their own valid authority.
- [ ] Changed refs, payload, target, policy or artifact invalidate the associated action. No direct network fallback occurs.
- [ ] A lost acknowledgement across restart yields one recorded external effect or an explicit unresolved state. A partial rollout blocks dependent writes.
- [ ] The dashboard distinguishes acknowledged deployment, observed artifact and health. Missing evidence cannot appear green.
- [ ] A synthetic regression links to a sanitized reproduction and a reviewed corrective run. No investigation can deploy or roll back by itself.
