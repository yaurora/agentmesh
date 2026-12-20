# 07 — Checkpoints, Git Bundles & Cross-Domain Replication (`MS07`)

[Modular Map](README.md) · [PRD §4 FR-9.2/9.7](../../product/prd.md#fr-9--teams-and-continuity-across-machines-post-release) · [PRD §4 FR-10.5](../../product/prd.md#fr-10--persistent-agent-teams-across-one-owners-machines-target-plane-3-strategy)

> [!NOTE]
> The `2026-12-18` four-peer loopback `ClassAHandoff` prototype completed two signed blob transfers over three fixed local witness directories with details and bounds recorded in [design.md §4.7](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target).

## Responsibilities

- Capture signed causal checkpoint records linking goal context, approved decisions, task progress, executed checks, artifact digests, budget metrics, and concrete next step.
- Package milestone Git closures and transfer large evidence/artifacts across stdio MCP limits (`<512 KiB` per chunk, with multi-chunk streaming so total evidence is never capped at one chunk).
- Filter secret patterns and write-scope violations **before** exporting any bundle or artifact, as well as re-verifying upon receipt.
- Verify received Git bundles with **Git hooks disabled** and confirm every base object is either already durably present at the destination or included in the verified bundle closure.
- Strictly separate five durability stages (`saved`, `synced`, `recoverable`, `verified`, `delivered`) and prove single-host survival across **two physical failure domains** via independent context restoration without original disk access.
- Retain both diverging/rejoined candidates (such as active and offline branches) without discarding either work stream.

## Actors, Inputs & Resulting Information

- **Actors:** Worker Checkpoint Emitter, Git Mirror / Replica Store(s), Independent Verifier / Surviving Peer.
- **Inputs:** Milestone commits, base SHA, checkpoint metadata, artifact blobs, target failure-domain storage nodes.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `SignedCheckpointEnvelope`: monotonic epoch + milestone sequence, causal parent pointer, goal/decision/task/check/artifact/budget/next-step summary, Ed25519 signature over canonical fields.
  - `BundleChunkTransfer`: content SHA-256 digest, total size, sequence of `<512 KiB` chunks (no single-chunk cap on total bundle or evidence size), pre-export secret scan flag, hook-disabled bundle check status.
  - `DurabilityStageStatus`: `saved` (local disk), `synced` (replicated transport receipt), `recoverable` (independent full restoration acknowledged from a distinct physical failure domain by revision-bound signed receipt), `verified` (independent checks passed in [09](09-verification-delivery.md)), `delivered` (accepted/Class B completed in [09](09-verification-delivery.md)).

## Happy Path

1. Worker filters uncommitted/committed outputs against secret patterns and `writeScope` before generating a Git bundle anchored to immutable base commits plus complete causal checkpoint metadata.
2. Bundle and evidence artifacts transfer in `<512 KiB` verified chunks across one or more replicas without capping multi-chunk total payload size.
3. Receiving replica checks SHA-256 digests, unpacks/validates the Git bundle with **hooks disabled**, confirms all base objects are durably present or included, and restores full run context (`goal, decisions, tasks, checks, artifacts, budget, next step`) into a fresh workspace with zero access to the producer's disk.
4. Once independent context restoration completes, the second physical domain returns a signed receipt bound to that exact milestone revision, promoting state to `recoverable`.

## Denial, Outage & Recovery

- **Five-stage non-conflation:** A bundle marked `saved` or `synced` never implies `recoverable` until independent cross-domain restoration is proved. A `recoverable` milestone never claims `verified` without independent check execution ([09](09-verification-delivery.md)), and `verified` never triggers automatic `delivered` publication.
- **Hook-free bundle verification & missing bases:** Bundles missing base commits from destination stores, carrying malformed signatures, or triggering disallowed Git hook/config patterns fail verification before touching replica refs.
- **Secret filter before export & after receipt:** Candidate secrets (tokens, keys, `.env` credentials) are scrubbed/blocked **before leaving the producer host** and re-checked by receivers. Zero secret copies ever replicate to backups.
- **Dual-candidate preservation:** When a partitioned or stale writer later synchronizes against a newer epoch milestone, surviving replicas keep both candidate branches and signed checkpoints separated by epoch/branch ID for operator/verifier review (`08`, `09`).

## Module Handoff

Hands validated `recoverable` cross-domain Git closures and signed checkpoint receipts (`MS07`) to [08 — Movable Authority, Failover & Rejoin](08-failover-rejoin.md) and [09 — Independent Verification & Delivery](09-verification-delivery.md).

### Local implementation boundary · 2026-12-20

Before a Class A worker reports completion, compare the current clean Git head with the latest acknowledged milestone for this attempt and epoch. A skipped oversize upload, dirty tree or missing evidence blocks completion. A saved milestone alone cannot establish independent restoration.

### MS08 handoff notification

The [local relay](../../../packages/mesh-anchor/src/raft-relay.ts) sends only a content digest and revision between trusted authority processes. A notice cannot authorize restoration or takeover. The receiver fetches through its own scoped Mesh client, verifies the checkpoint and publishes its signed receipt. Duplicate notices for the last acknowledged revision must not be interpreted as the next checkpoint. An earlier acknowledgement cannot confirm a newer milestone. If a heartbeat extends the same lease during restoration, only a definitive revision conflict permits a bounded receipt retry against the same confirmed parent and unchanged milestone. Preserve verified bytes after a lost acknowledgement. Never retry an ambiguous write blindly.

## Acceptance Cases

- **`MS07-01` (`positive` — Multi-chunk `<512 KiB` transfer passes SHA-256 integrity):** Bundle or evidence bundle exceeding `1.5 MiB` splits into `<512 KiB` chunks with no 1-chunk total limit and reassembles identically with SHA-256 verification.
- **`MS07-02` (`negative` — Secret content or out-of-scope file blocked before export):** Worker output containing a credential pattern or out-of-scope path fails pre-export filter -> zero secret bytes transmit over `/mesh/` or reach backup replicas.
- **`MS07-03` (`negative` — Missing base object or hook-enabled bundle rejected):** Receiver inspects bundle with Git hooks disabled and detects a missing base SHA or tampered signature -> import aborts before updating staging refs or marking `synced`/`recoverable`.
- **`MS07-04` (`negative` — Local save or unverified copy stays distinct from `recoverable` and `verified`):** Single-disk checkpoint writes mark `saved` only, single-domain copies fail to claim `recoverable`, and unverified backups never gain `verified` or `delivered` status.
- **`MS07-05` (`positive` — Both diverged candidates preserved across rejoin):** Reconnecting worker pushes a conflicting/offline candidate after another host reached Milestone 3 -> store keeps both candidate branches separately with distinct causal lineage and zero silent overwrite.
- **`MS07-06` (`negative` — Unsigned or mismatched causal checkpoint rejected):** Checkpoint lacking valid signer key or claiming an invalid causal/epoch parent -> rejected fail closed without updating goal head pointers.
- **`MS07-07` (`positive` — Independent cross-domain restoration emits revision-bound signed receipt):** Surviving second physical domain with zero access to producer disk restores full context (`goal, decisions, tasks, checks, artifacts, budget, and next step`) from replicated bundle closure and emits a signed receipt bound to that revision before `recoverable` is granted.
