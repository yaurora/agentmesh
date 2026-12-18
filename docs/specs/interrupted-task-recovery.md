# Recover interrupted agent tasks from verified checkpoints

> **Scope Reconciliation (2026-12-18):** This specification covers the legacy `#19` assigning-host coordinator recovery workflow (including **Waiting for stop confirmation** prompts). Target Delivery Anchor checkpoints across two physical failure domains and movable continuity failover are specified in [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md), [`07-checkpoints-replication.md`](mesh/07-checkpoints-replication.md), and [`08-failover-rejoin.md`](mesh/08-failover-rejoin.md).

## Problem Statement

When my laptop wakes up, Agent Mesh can collect a result that arrived while I was away. When the worker itself stops halfway through a change, I need to know what survived, whether the first agent can still write, and how to finish safely. Sending the original prompt again can lose edits, repeat a migration, double-charge a service or leave two agents changing the same project. If the only copy lives on the failed machine, moving to another machine may be impossible.

## Solution

Open the interrupted task in the live team graph. See the last confirmed worker, last verified checkpoint, completed work, remaining steps, unsaved changes and any external action with an uncertain outcome. If the original attempt is still running, reconnect to it. If it has stopped, review a recovery plan and continue on the original host or an authorized replacement. Keep one task history and show each execution attempt separately.

A checkpoint contains portable project work and a concise handoff. A replacement provider can use that handoff without access to the previous provider’s private session. The first release requires operator confirmation for a new execution attempt. Reconnection and status reconciliation remain automatic.

## User Stories

1. As a developer, I want my remote agent to keep working while my laptop sleeps, so that reconnecting does not start the job again.
2. As a lead, I want a checkpoint at a meaningful milestone, so that an interruption loses as little verified work as possible.
3. As an operator, I want to request a checkpoint before taking a worker offline, so that I can plan maintenance safely.
4. As a developer, I want the checkpoint to identify the exact code revision and captured edits, so that I can reproduce what the agent saw.
5. As a developer, I want completed steps distinguished from verified checks, so that the next agent knows which assumptions to test.
6. As a lead, I want to know which checkpoint has reached another machine, so that I can judge what survives loss of the worker.
7. As an operator, I want partial, oversized or unsafe snapshots clearly identified, so that I never mistake a progress report for a usable backup.
8. As a project owner, I want to restrict where checkpoint contents may be stored and restored, so that source code stays inside approved boundaries.
9. As a developer, I want a disconnection to trigger a status check before any restart, so that a sleeping network link cannot cause two writers.
10. As a lead, I want to resume a compatible stopped session on its original machine, so that I can retain useful local context.
11. As an operator, I want to restore an isolated worktree from a verified copy when the original machine is unavailable, so that I can finish a task after a hardware failure.
12. As a lead, I want to select a different permitted provider for the same role, so that another agent can continue when a runtime is unavailable.
13. As a developer, I want changes made after a checkpoint shown before restoration, so that recovery cannot overwrite newer work.
14. As a reviewer, I want to compare the checkpoint, destination and outstanding side effects before confirming, so that the consequences are clear.
15. As an approver, I want permissions from the old attempt invalidated, so that a different agent cannot inherit a previous approval.
16. As an operator, I want to reconcile the outcome of a deployment or migration before continuing, so that an irreversible action is never repeated blindly.
17. As a lead, I want two simultaneous recovery requests to produce at most one replacement, so that different operators cannot race each other.
18. As an operator, I want an interrupted recovery to resume its own status check after a daemon restart, so that a lost acknowledgement cannot create a second agent.
19. As a contributor, I want the original worker’s late result preserved separately, so that it cannot overwrite the current attempt or wake the lead twice.
20. As a QA member, I want dependent tasks to remain blocked until the recovered task succeeds, so that I never validate stale work.
21. As an operator, I want to cancel recovery and preserve the evidence, so that I can intervene manually without losing the original work.
22. As a security reviewer, I want an audit trail of who authorized each handoff and where it went, so that I can reconstruct the decision without exposing prompts or credentials.
23. As a user of an external A2A service, I want to know when only status recovery is supported, so that I do not expect the bridge to recreate an opaque remote execution.
24. As a project owner, I want to expire or delete a checkpoint and see what remains recoverable, so that retention follows project policy.

## Implementation Decisions

### One logical task, one active attempt

- Reuse the run, member, logical task and attempt identities from #18. The original assigning host is the sole recovery coordinator for that task, including nested delegations. The lead may view authorized descendants without assuming the immediate caller’s right to restart them. If the coordinator cannot be reached, recovery waits.
- Preserve existing MCP and A2A wire states. Overlay recovery facts on the task history. Track connectivity, confirmed execution state, checkpoint availability and recovery phase independently. A missing callback, expired credential, timeout, empty discovery result or stale heartbeat proves neither death nor cancellation.
- First reconcile using the existing status operation or A2A `GetTask` with the persisted remote ID. A running attempt stays attached. An input request returns to the same approval flow. A missed successful result settles the task. A canceled task stays canceled. A lost dispatch reply is an uncertain outcome requiring lookup by the original correlation key. Never replay a spawn or A2A message to learn whether it ran.
- A recovery attempt may start only after the previous worker has durably retired the old attempt and confirmed execution stopped, or a trusted management system has verifiably disabled that worker’s ability to resume or write. A stop request, a human guessing the worker is dead, or revoking mesh access alone is insufficient. If the host cannot prove isolation, display **Waiting for stop confirmation**. Provide no force-start override. A permanently lost host requires both a surviving checkpoint and independent proof of isolation. Unsupported environments must say which evidence is missing.
- Accept a retirement receipt only from the authenticated host responsible for that attempt. It must persist the retirement before acknowledging it and reject future dispatch or resume for the same attempt, including after restart. Independent isolation evidence must come from an administrator-configured trusted authority, bind the original worker identity, task, attempt and fresh recovery challenge, and remain enforceable through any restart. Verify it again at claim time. A restored host must reconcile ownership before it can rejoin. Without a supported verifier, only the original host can attest retirement.
- Serialize recovery against completion, cancellation and permission actions. Re-read the current attempt and revision inside the durable transition. A late success before replacement wins and invalidates the pending plan. After ownership changes, updates from retired attempts are history only. Deduplicate callbacks by attempt, verified peer and sequence.

### What constitutes a checkpoint

- Run recovery on explicitly enrolled projects and authorized tasks. At a reported milestone or operator request, ask the executing host for a consistent snapshot at a safe point. If work is changing, defer capture and show the last verified checkpoint. Never interrupt a live turn just to take a snapshot. A completed task needs no new execution.
- Store a versioned manifest with opaque checkpoint ID, logical task and attempt, source peer, project identity, capture time and sequence, immutable Git base and resulting tree identity, artifact sizes and digests, approved objective, completed milestones, verified checks and outcomes, remaining steps, unresolved side effects and applicable policy references. Retain an optional host-local session reference separately. No raw transcripts, private reasoning, inherited environment, bearer tokens, key material or permission grants.
- A portable checkpoint requires a reproducible Git base and a complete, bounded set of approved changes, including additions and deletions. Validate that the worktree belongs to the allowlisted project. Record explicit omissions. If required state is missing, unsupported, redacted or truncated, mark the capture incomplete and keep the prior verified checkpoint. Existing #14 display diffs may omit content and cannot by themselves serve as recovery images.
- Start with regular text files, an immutable base available on the destination, and a manifest of relative paths, operations and content digests. Reject path escapes, absolute paths, symlinks, unsafe Git metadata, credential-like content, unsupported file types and changes outside the authorized project. Apply count and byte limits before accepting or unpacking data. Never execute instructions embedded in an artifact. Do not silently include ignored local files. Explicitly surface required local dependencies that cannot be transferred.
- Keep manifest and artifact storage private to the daemon account, outside the checkout. Use the existing single-writer, atomic persistence model. Stage and verify immutable content before committing the manifest reference. A partial write cannot replace a known-good checkpoint. Enforce project size, retention and export policies. Pin a selected checkpoint while a recovery is active. Expiration or deletion removes recoverability and preserves a minimal audit record.
- Distinguish **local only**, **portable**, **incomplete** and **expired**. A local checkpoint is usable only on the original host with verified local state. Portable means an independently authorized copy has been durably acknowledged and verified by the assigning host. A manifest or digest alone cannot establish availability. Default to local storage until project policy authorizes export. If the caller sleeps, retain the local copy and resume permitted replication after reconnect.

### Recovery workflow

1. **Inspect.** Show checkpoint age, availability, verification results, source, remaining work, confirmed worker state and known gaps. Show **Status only** for unsupported services and **No verified checkpoint** when none qualifies. A new task is a separate explicit action.
2. **Prepare.** The operator chooses the original host or a specific replacement peer, allowlisted destination project, member and permitted provider. Offer same-session continuation only when the host can positively identify and safely resume that session. Otherwise propose a fresh agent with a portable handoff. Never change the provider silently.
3. **Validate.** Verify the source identity, export and import policy, current destination evidence, project mapping, base commit, checkpoint digest, required tools and provider availability. Match the repository through an explicit project mapping and immutable Git evidence, never a path or project name alone. Any unavailable check, rejected credential or incompatible target blocks execution with a corrective action. Keep the checkpoint intact.
4. **Review.** Present source and destination, proposed mode, worktree changes, omitted work, verification steps, outstanding permissions and uncertain external effects. Bind confirmation to the operator, task revision, current attempt, checkpoint digest and exact destination. A changed plan requires a new review. Require independent resolution of ambiguous writes, pushes, deployments or other external effects. Never replay them from a transcript. If an outcome cannot be verified, pause for manual intervention.
5. **Claim.** After proof of retirement or isolation, persist a unique recovery request, next attempt number, new `meshTaskId` and destination before dispatch. Only one request can claim the expected revision. Repeating a request returns its recorded outcome. A competing request sees the active recovery. The receiving host durably deduplicates worktree and agent creation by the claim. A restart or lost reply reconciles that claim. An unresolved claim blocks another replacement.
6. **Restore.** Revalidate scope and evidence at use. Resume an eligible original session only if the workspace still matches and can be bound to the new attempt. Otherwise create a fresh isolated worktree at the approved base, materialize the verified content and compare the result to the recorded tree before starting the agent. Never overwrite an existing dirty workspace. Quarantine a mismatched restore and clean up only task-owned staging data.
7. **Continue.** Supply the approved objective, verified work, remaining steps and checks as a structured handoff. A replacement gets fresh project policy, permissions and short-lived credentials. Prior approval responses cannot authorize it. Rerun required checks against restored work before claiming success. Mark the new attempt active only after the selected host confirms its identity. Show the old and new bindings in #18 without adding a second logical task.
8. **Settle.** A successful current attempt satisfies dependencies and queues the normal summary once. A failed restore leaves a reason, the source checkpoint and attempt history. Canceling a plan before dispatch starts nothing. After dispatch follow normal cancellation and reconcile the outcome before allowing a new attempt. Closing the UI never cancels execution.

### Boundaries and compatibility

- The host-agnostic core owns manifests, integrity checks, durable claims, authorization context, attempt transitions, reconciliation and audit. Optional `HostRuntimeAdapter` capabilities supply verified session status, safe checkpoint capture, worktree restoration, retirement evidence and agent creation or resumption. A missing capability disables the associated action. Keep host SDK types outside the core and use pure Node persistence.
- Expose authenticated, versioned operations to describe availability, request or transfer a checkpoint, prepare and confirm recovery, query a claim and cancel it. Reuse the existing MCP bridge for cooperating coding peers and owner-checked Paseo RPCs for operator actions. Keep task credentials peer-, service-, task- and operation-bound. Recheck both project policies and the intended receiver at each transfer. Compare digests to the authenticated manifest before use. Permission to read status does not authorize source export, restoration or execution.
- For A2A 1.0 keep standard polling, cancellation and task semantics. Require an explicitly supported authenticated recovery capability on the same verified peer before offering execution recovery. No implicit switch to a different service or protocol on failure. Older peers and records retain normal status reconciliation. No synthetic checkpoint or new attempt inferred from legacy history.
- Use the team graph and workspace panel for inspection and confirmation. Hide unauthorized data and explain unavailable actions without disclosing other projects. Publish only bounded status and progress metadata to authorized viewers. Changes to the graph never dispatch work. Record operator, task, attempt, source, destination, checkpoint digest, decision and outcome in structured audit events. Exclude checkpoint contents, credentials and private session data from logs, push notifications and discovery.

## Testing Decisions

Test observable work, messages and authorization at the two existing seams from #1. Assert which agent actually ran, which files were restored and which result reached the caller. Do not treat an internal state change alone as a successful recovery.

- **Seam 1, mesh transport and host.** Extend existing restart, lost callback, idempotent spawn, permission replay, task credential and interrupted A2A tests. Run real coordinators and temporary stores for an assigning host, source and replacement behind the fake node. Use disposable Git repositories with known trees. Inject a disconnect before and after snapshot acknowledgement, claim persistence, dispatch and completion. Restart each side and verify one current owner, at most one new execution per claim, one logical history and no duplicate terminal wakeup.
- **Failure matrix.** Cover a live disconnected worker, confirmed stop, missing isolation proof, missing portable copy, partial publication, corrupt content, wrong base, unsafe paths, dirty destination, revoked project, changed provider, expired credentials, rejected transfer, double confirmation, stale approval, late completion, uncertain external effect and cancellation. Each unsafe case must produce an actionable state without executing work or changing unrelated files.
- **Seam 2, Paseo SDK.** Extend the plugin entry-point harness for lifecycle hooks, host restart, settings, worktree creation, queued notifications, permission prompts and live task views. Show the distinction between reconnecting, continuing a compatible session and starting a fresh provider. Verify confirmation becomes invalid when the plan changes. Exercise all actions on compact and wide layouts.
- **Release evidence.** On real machines, first disconnect a caller while work continues. Verify it reconnects without another spawn. Next checkpoint a controlled edit, stop the source attempt, recover on the original host and compare the restored tree and checks. Repeat with an independently saved checkpoint and a different authorized host and provider. Make the old worker reconnect. Verify it cannot resume the retired attempt or settle the replacement. Record sanitized evidence and explicitly report untested combinations.

## Out of Scope

Automatic scheduling, unattended failover, copying provider memory or hidden reasoning, live filesystem mirroring, replicating credentials, reviving an opaque third-party A2A session, automatic pushes or deployments, and a new infrastructure management service. Recovery does not promise exactly-once execution of arbitrary external commands or restoration of work never captured.

## Further Notes

Depends on #18 for durable run, task and attempt identity and the operator view. Deliver in order of verified local checkpoints, safe same-host continuation, then authorized portable recovery. Preserve the original #1 reconnect path throughout.

### Acceptance criteria

- [ ] A still-running worker survives a caller disconnect. A lost response, uncertain stop or unresolved claim cannot trigger a duplicate launch.
- [ ] A checkpoint is marked portable only after an authorized independent copy is durable and verified. A failed capture leaves the prior valid copy usable.
- [ ] A stopped task continues from verified work on its original host. A replacement host with a different approved provider can restore the same tree and complete the remaining work.
- [ ] A permanently unavailable source with no independent proof of isolation stays blocked. After verified isolation and with a portable copy, recovery does not depend on reaching the source.
- [ ] Tampering, stale confirmation, unverified external effects, policy denial and incompatible targets stop recovery without overwriting user work or silently reassigning it.
- [ ] Concurrent recovery requests and a restart during dispatch yield at most one replacement. Late callbacks and old approvals cannot affect it.
- [ ] One logical task remains visible with all attempts, one current owner and accurate downstream dependencies. The caller receives the accepted result once.
- [ ] Legacy and unsupported peers retain status recovery. Checkpoint contents and credentials never appear in unauthorized views, discovery or audit logs.
