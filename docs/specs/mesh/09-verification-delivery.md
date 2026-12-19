# 09 — Independent Verification, Bounded Repair & Class B Delivery (`MS09`)

[Modular Map](README.md) · [PRD §4 FR-7.3](../../product/prd.md#fr-7-security-policy--trust-boundaries) · [PRD §4 FR-9.4](../../product/prd.md#fr-9--teams-and-continuity-across-machines-post-release) · [ADR-0012](../../adr/0012-delivery-anchor-and-autonomous-failover.md)

## Responsibilities

- Verify every completed candidate autonomously against the operator's executable criteria and pinned plan in a clean, hook-disabled isolated worktree (`06`), preferring a distinct fresh verifier peer (`different_peer`) and transparently flagging single-peer fallback (`same_peer_fresh_worktree`) or refusing when `strict_different_peer` applies.
- Transfer multi-chunk evidence logs/artifacts (`<512 KiB` per chunk, zero 1-chunk total cap) and execute bounded automated repair loops (`maxRepairRounds`, `maxAttempts`, `maxWallClockMs`).
- Resolve all five escalation kinds (`budget_exhausted`, `business_ambiguity`, `policy_conflict`, `class_b_approval`, `result_review`) without silent bypasses.
- Enforce **cross-host Class B durability and fencing** across host loss: record intent, fencing epoch, approved commit, operation ID, payload digest, and explicit human approval (bound strictly to the exact operation, approved commit, and valid epoch, never a generic per-epoch approval) in protected storage surviving original host loss **before** any external action, tie execution to receiver or `egress://` fencing with **zero ambient external write keys on worker hosts**, and block both automatic cross-host replay and blind operator retry on unknown external results until external receipt reconciliation finishes.

## Actors, Inputs & Resulting Information

- **Actors:** Independent Verifier Peer, Delivery Authority, Human Operator (Cockpit), Protected External Receiver / Target `egress://` Gate.
- **Inputs:** Candidate `recoverable` Git closure (`07`), executable acceptance criteria (`06`), reviewer policy (`different_peer` vs. `strict`), explicit Class B approval grant (`Check 5` in `03`).
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `VerificationVerdictRecord`: candidate commit SHA, verifier peer + isolation attribution (`different_peer` or `same_peer_fresh_worktree`), passed/failed criterion summaries, chunked evidence artifact refs, repair round index.
  - `EscalationTicketRecord`: kind (`budget_exhausted`, `business_ambiguity`, `policy_conflict`, `class_b_approval`, `result_review`), diagnostic summary, candidate commit scope, operator action options.
  - `DurableClassBIntentRecord`: protected off-worker record written pre-execution holding operation ID, normalized payload digest, approved commit SHA, active fencing epoch, explicit operator Class B approval bound to that exact operation, commit, and valid epoch (never generic per-epoch approval), and reconciliation state (`pending_intent`, `unknown_result_blocked`, `reconciled_confirmed`, `reconciled_not_applied`).

> [!NOTE]
> **Target vs. `f7c3711` implementation boundary:**
> Local Class B guard files on one Anchor host (`0o600` receipt state in `f7c3711`) do not survive loss of that host alone. Full cross-host durable Class B intent replication, receiver/`egress://` fencing without ambient worker keys, and `egress://` gateway enforcement are target architecture in `ADR-0012` Phases 2–3, not yet delivered end-to-end on `f7c3711`.

## Happy Path

1. A candidate milestone enters verification in a clean isolated worktree on a distinct peer (`different_peer`), running criteria with Git hooks disabled and uploading multi-chunk `<512 KiB` evidence logs (`MS09-01`).
2. Failed verification criteria generate structured findings and route back through [06](06-project-execution.md) into bounded automated repair until `verified` passes or retry/wall-clock limits trigger an escalation.
3. For runs **configured to require human result review**, promotion pauses after verification with a `result_review` ticket until the operator reviews candidate evidence and explicitly approves promotion (`MS09-02`). Runs not configured for human result review promote Class A `acceptedRef` automatically once verified while still blocking Class B mutations until explicit `Check 5` consent.
4. For any Class B mutation (PR, merge, deploy, external API write), protected durable storage outside the worker first commits `DurableClassBIntentRecord` (`epoch`, `approvedCommit`, `operationId`, `payloadDigest`, `Check 5` approval bound to that exact operation, commit, and valid epoch, never generic per-epoch approval). Only then does a fenced, scoped short-lived token authorize the `egress://` or receiver-verified external call. Confirmed receipts finalize `delivered`.

## Denial, Outage & Recovery

- **Verification never implies delivery:** Passing checks advances status to `verified` only, keeping Class B external effects fenced until explicit Class B checks pass.
- **Bounded loop exhaustion & ambiguity:** Exceeding `maxRepairRounds`, total attempt caps, or hitting `business_ambiguity`/`policy_conflict` pauses automated execution immediately and surfaces structured options in [10](10-cockpit.md).
- **Local Class B guards insufficient across host loss:** Because local guard state on a single crashed worker or single Anchor cannot protect against cross-host replay if the original host disappears mid-dispatch, durable off-worker Class B intent + receiver/`egress://` fencing is mandatory before live external writes.
- **Unknown external result blocks replay and blind retry:** If worker or Anchor crashes mid-Class-B dispatch with an uncertain network outcome, state moves to `unknown_result_blocked`. Surviving peers block automatic cross-host replay AND block blind operator retry until external receipt inspection (`reconcile`) confirms whether the operation executed.

## Module Handoff

Presents `VerificationVerdictRecord`, `EscalationTicketRecord`, and `DurableClassBIntentRecord` states (`MS09`) to [10 — Cockpit & Lifecycle Views](10-cockpit.md).

### Local implementation boundary · 2026-12-20

The verifier reads the current token immediately before launching the next check. A locally expired job cannot submit a passing verdict. The local integration test crosses the original deadline, renews and submits evidence for the pinned candidate. This does not open Class B execution.

## Acceptance Cases

- **`MS09-01` (`positive` — Independent verifier passes on distinct peer with multi-chunk evidence):** Candidate executes criteria on a different fresh peer with multi-chunk evidence transfer (`<512 KiB` per chunk, exceeding 1 MiB total) -> records `different_peer` verdict, uploads evidence digests, and skips producer disk access.
- **`MS09-02` (`positive` — Review-gated run pauses post-verification until human approval):** Run configured with `requireHumanResultReview` completes verification (`verified`) -> pauses promotion and raises `result_review` escalation while leaving `acceptedRef` unpublished until operator approval (runs without review gate promote Class A `acceptedRef` without gating Class A on `result_review`, while keeping Class B gated).
- **`MS09-03` (`positive` — Bounded repair resolves failure then escalates when exhausted):** First verification round fails -> routes back into bounded repair (`repairRound = 1`) and passes OR exceeds `maxRepairRounds` -> freezes execution under `budget_exhausted` without infinite retries.
- **`MS09-04` (`positive` — Single-peer fallback marked honestly, strict mode rejects self-check):** Only one online peer exists -> default preference marks `same_peer_fresh_worktree` transparently in verdict and UI, whereas strict mode holds `verifying` without self-verification.
- **`MS09-05` (`negative` — Class B dispatch without exact operation/commit/epoch intent fails closed):** Attempted external mutation where worker holds ambient keys or lacks pre-committed off-worker intent binding the exact operation, payload digest, approved commit, and valid epoch -> rejected before any external call (`egress://` / receiver fence).
- **`MS09-06` (`negative` — Digest, commit, stale-epoch mismatch, or generic approval fences Class B):** Approved Class B operation ID replayed with altered payload digest, different commit, stale epoch, or a generic per-epoch approval -> fenced fail closed (`409`/denied) with zero external side effects.
- **`MS09-07` (`negative` — Cross-host outage with unknown Class B outcome blocks auto-replay and blind retry):** Protected external call times out just as executing worker or authority host crashes -> state moves to `unknown_result_blocked` across survivors, blocking both automatic cross-host replay and blind manual retry until external receipt reconciliation confirms prior status.
