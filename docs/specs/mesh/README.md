# Modular Specifications (`MS01`–`MS10`)

**Paseo scope · 2026-12-22.** [ADR-0017](../../adr/0017-mesh-only-plugin.md) removes the team strategy from the Paseo plugin. Apply the machine, access and standalone execution requirements below. Organizational scenarios and team replication are historical for this adapter.

> **Paseo-Native Specification Update (2026-12-20):** [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md) and [paseo-native-mesh.md](../paseo-native-mesh.md) are the current Paseo-native specification (`PN-01` fixed & locally verified at `637eaa1` — `42` focused pass, `676` full pass / `11` skipped, new `PN-01.2`/`.3` checks not at `e814b7c`, `@live` pending; `PN-02`..`PN-04` approved targets ([proposed remote Git design](../../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02))), superseding mandatory `google/agentmesh` Hub/Router startup blocking and `etcd` ([ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md) / `spec/managed-raft` `ADR-0015`). The `MS01`–`MS10` specs below remain binding for preserved safety/recovery invariants and the separate non-Paseo `acp://`/`a2a://` track.
>
> **Preserved safeguard mapping (`MS05`, `MS07`, `MS09` → `PN`):** `MS05` (live capability validation, receiving-side recheck, machine-native providers, zero silent downgrade) → `PN-01` / `PN-03`; `MS07` (pre-export secret filter, hook-disabled isolated bundles, independent cross-domain restoration proof before claiming recoverability) → `PN-04` continuity invariants; `MS09` (independent verification, bounded repair, explicit commit/epoch-bound Class B consent with receipt reconciliation before replay) → `PN-03` / `PN-04`.

Target modular specification suite for the `agentmesh` autonomous delivery network over `google/agentmesh` (`v0.4.0+`) and [ADR-0012](../../adr/0012-delivery-anchor-and-autonomous-failover.md). It decomposes [PRD FR-8.3](../../product/prd.md#fr-8-setup-config-generation--diagnostics), [PRD FR-9](../../product/prd.md#fr-9--teams-and-continuity-across-machines-post-release), and [PRD FR-10](../../product/prd.md#fr-10--persistent-agent-teams-across-one-owners-machines-target-plane-3-strategy) into ten actionable engineering modules (`69` cases).

> [!NOTE]
> **Target vs. current evidence (`f7c3711` / `2026-12-18`):**
> Named records inside `MS01`–`MS10` illustrate required domain information only and are not approved wire schemas or existing APIs. Scenarios are labeled `positive` or `negative` as acceptance cases, not verified test results. Existing local unit tests (such as `packages/` Seam 1/2 suites) and the legacy 58-criterion BDD inventory do not verify these target `MS` contracts. Prior `44a2300` Step 1D checks verified an independent Anchor across worker crashes, and `2026-12-18` `P0` loopback runs verified digest-pinned install, loopback onboarding, and post-completion HTTP `502` on sole-Anchor removal. In the `2026-12-18` [four-peer loopback experiment](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target), a peer restored Milestone 2 from its own disk after the sole Anchor stopped. That receipt grants no authority, and physical host loss remains untested. In the `2026-12-18` `ClassAHandoff` four-peer loopback run ([design.md §4.7](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target)), after two automatic transfers and simulated loss of the producer, control plane, stopped Anchor service/killed Anchor node, and one of three fixed local witness directories, a pre-authorized successor committed Milestone 3 in Epoch 2 with replay rejected and no accepted ref, leaving physical host loss, general HA, and production readiness open. [ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 physical Raft (`etcd v3` over Tailscale mTLS) proposal is historical and superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md) (no `etcd` or Hub mandate). Multi-host whole-host loss takeover without `etcd` and offline candidate branches remain unimplemented target architecture.

## Simplification review

The [owner workflow](../../architecture/owner-workflow.md#proposed-module-map) groups these ten contracts into five responsibilities for evaluation. Keep the existing module IDs, production boundaries and acceptance cases. The [cross-module checks](../acceptance.md#owner-workflow-review) cover lost routes, missing recovery prerequisites, phone closure and projects without a remote. No test of the host directory alone establishes execution rights.

## Implementation in progress

**2026-12-20 · Local integration only.** The table below records code and reproducible test surfaces. A module can have local coverage and still lack end-to-end acceptance. The historical baseline follows it. Keep the [cross-module checks](../acceptance.md#owner-workflow-review) open until the specified environments are exercised.

| Module | Local implementation and tests | Remaining acceptance |
| --- | --- | --- |
| MS01 | Digest-specific runtime slots, verified legacy reuse and rollback with one identity. `managed-first-use.test.mjs` uses fixture binaries. | Real upgrade and rollback across supported hosts |
| MS02 | Independent selected-daemon directory, bounded output and error isolation in `presence.test.mjs`. | Physical discovery, enrollment and changed identity |
| MS03 | Receiver decisions, separate project execution grants, removal exchange, fresh introductions and quarantine in `machines.test.ts` and `team-state.test.ts`. | End-to-end re-entry and complete offline artifact quarantine |
| MS04 | Interface change keeps a healthy follower. A short simulated route loss preserves agent, attempt and epoch in `legacy-profile.test.mjs` and `anchor-worker.test.ts`. | Physical roaming with rotation and backup router evidence |
| MS05 | Placement refresh and last-moment access checks in `placement.test.ts`, `tasks.test.ts` and `tasks.test.mjs`. | Live provider and project changes on separate hosts |
| MS06 | Durable submission, immutable payload, launch uncertainty, preparation release and wake-up ordering in `tasks.test.ts` and `a2a.test.ts`. | Reconcile external launches without handles and test process death across hosts |
| MS07 | Worker completion requires the current clean head and acknowledged milestone. Bundle restore tests use separate local directories. | Independent physical restore and diverged candidate retention |
| MS08 | Lease limits, stop retries, fixed membership and successor polling in `anchor-worker.test.ts`. [Three-process etcd harness](../../runbooks/raft-local.md) *(historical; ADR-0014 superseded by ADR-0016)* exercised a private continuation. | Whole-host loss takeover without `etcd`, offline candidates, and fail-closed takeover blocking when authority/evidence is missing |
| MS09 | Verifier reads renewed lease through evidence submission in `anchor-verifier.test.ts`. | Live independent verifier and cross-host external-effect enforcement |
| MS10 | Stream recovery, stale action locks, task-scoped quorum evidence, latest checkpoint and takeover blockers in `live.test.mjs` and `cockpit.test.mjs`. | Physical iPhone return, complete recovery receipts and candidate comparison |

## End-to-End Module Map

| Module | Owns | PRD Clauses | Cases | Implementation Status (`f7c3711` / `2026-12-18`) |
| :--- | :--- | :--- | :--- | :--- |
| [01-runtime](01-runtime.md) | Plugin acquisition, verified runtime, host identity, owned lifecycle | `FR-5.5`, `FR-8.3` | `MS01-01`..`MS01-06` | Isolated macOS `arm64` `0.21.3` self-start verified ([design.md §4.7](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target)), external defaults isolated, preview `3fd2627` & other platforms external |
| [02-discovery-enrollment](02-discovery-enrollment.md) | Pre-mesh hosts vs. catalog discovery, auto local network, invites | `FR-1.3`, `FR-8.3` | `MS02-01`..`MS02-06` | Local catalog-only loopback hub checked ([design.md §4.7](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target)), local rotation recovery checked, remote enrollment and pairing open |
| [03-pairing-access](03-pairing-access.md) | Five trust checks, ADR-0009 relation, consent & revocations | `FR-6`, `FR-7.2`, `FR-7.3`, `FR-10.1` | `MS03-01`..`MS03-08` | Nonce/peer local binding present, 5-gate target |
| [04-connections](04-connections.md) | CP vs. router reachability, roaming, backup routers, missed-rotation recovery | `FR-7.1`, `FR-8.3`, `§5` | `MS04-01`..`MS04-07` | Local router attachment checked, `#77` & roaming core present, local rotation recovery checked, combined roaming and rotation (`MS04-07`) open |
| [05-capabilities-placement](05-capabilities-placement.md) | Capability ranking, native providers, receiving-side recheck | `FR-10.2`, `FR-10.4`, `FR-10.6` | `MS05-01`..`MS05-06` | Local team ranking exists, full live selection target |
| [06-project-execution](06-project-execution.md) | Team/repo scope, hierarchy, pinned plan, worktree & dispatch dedup | `FR-4.2`, `FR-9.6`, `FR-10.3`, `FR-10.5` | `MS06-01`..`MS06-07` | Core hierarchy & worktrees exist, dedup/lock target |
| [07-checkpoints-replication](07-checkpoints-replication.md) | Causal records, Git bundles, chunks, 5 durability stages | `FR-9.2`, `FR-9.7`, `FR-10.5` | `MS07-01`..`MS07-07` | Mirror, `<512 KiB` chunks, `2026-12-18` [loopback M2 restore](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target) & `ClassAHandoff` loopback run (simulated fixed witnesses, physical loss untested) |
| [08-failover-rejoin](08-failover-rejoin.md) | Movable authority, lease-expiry stop, offline candidates, whole-host loss | `FR-8.3`, `FR-9.3` | `MS08-01`..`MS08-08` | Fixed Anchor takeover exists. Post-`502` restore & `ClassAHandoff` loopback M3 continuation passed ([design.md §4.7](../../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target)). [ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3`) superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md); offline and whole-host targets open |
| [09-verification-delivery](09-verification-delivery.md) | Independent verification, bounded repair, cross-host Class B fencing | `FR-7.3`, `FR-9.4` | `MS09-01`..`MS09-07` | Local `#82`–`#83` guard exists, cross-host & egress target |
| [10-cockpit](10-cockpit.md) | Overview and three other destinations, wide/compact layouts, `1`/`2`/`3+` lifecycles | `FR-5.3`, `FR-9.5` | `MS10-01`..`MS10-07` | Local `#84` UI exists, `#55` & first-use UI signoff open |

## Canonical Context & Reconciled Specs

- **Architecture & Decisions:** [Architecture Design](../../architecture/design.md) · [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md) · [ADR-0012](../../adr/0012-delivery-anchor-and-autonomous-failover.md) · [ADR-0014 (superseded)](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md) · [ADR-0005](../../adr/0005-exclusive-coordinator-succession.md) · [ADR-0007](../../adr/0007-distributed-team-state.md) · [ADR-0008](../../adr/0008-persistent-agent-teams.md) · [ADR-0009](../../adr/0009-app-introduced-machines.md) · [ADR-0010](../../adr/0010-machine-native-providers.md)
- **Acceptance & Roadmap:** [Acceptance Index](../acceptance.md) · [PRD P0-First Roadmap](../../product/prd.md#revised-p0-first-delivery-roadmap-target)
- **Plane 3 & Legacy Companion Specs:** [Agent Teams](../agent-teams.md) · [Mesh Team Redesign](../mesh-team-redesign.md) · [Interrupted Task Recovery](../interrupted-task-recovery.md) · [Distributed Team State](../distributed-team-state.md) · [Cross-Session Coordination](../cross-session-coordination.md) · [Live Agent Team Graph](../live-agent-team-graph.md)

## Cross-Module Failure Scenarios

1. **Creator, control plane, original router, Anchor, and store lost together mid-run (`04`, `07`, `08`, `09`, `10`):**
   - Protected active worker stops strictly at lease expiry (`08`).
   - Authorized surviving hosts continue automatically from the last confirmed milestone only when four conditions hold simultaneously: validated `recoverable` data across two physical failure domains (`07`), trusted reachable network with current peer evidence (`04`), valid movable logical authority (`08`), and an eligible placed worker (`05`).
   - If any condition fails (such as a two-host split or sole-Anchor outage), takeover blocks fail closed, Cockpit surfaces the exact missing condition, and Class B writes stay blocked.
2. **Router drop or IP roam during active work (`04`, `08`, `10`):**
   - While an authenticated router with current discovery evidence remains attached, Wi-Fi/hotspot/VPN address changes refresh dial endpoints without dropping the run (`04`).
   - If zero live authenticated routers remain, `/mesh/` routing fails with `503` service unavailable (`04`). This differs from the observed sole-Anchor post-completion outage, where a pinned operator read returned HTTP `502` even while attached to a surviving router (`08`).
   - Pre-authorized offline candidate work (planned future capability, not implemented) stays strictly isolated on a local candidate branch with zero shared writes or ownership claims (`08`).
3. **Partition, revocation, and stale writer return (`03`, `06`, `07`, `08`):**
   - Revocations may arrive stale across partitions, apply before any candidate replay or resumption, and quarantine outputs from removed peers (`03`).
   - Returning stale workers are fenced by monotonic epochs (`08`). Both offline and active candidate branches stay visible for explicit reauthorization and independent verification (`07`, `09`).
4. **Class B external mutation under host loss (`09`, `10`):**
   - Local host guards do not survive host loss. Target behavior requires protected durable storage across host failure for operation intent, epoch, operation ID, payload digest, and explicit approval before any external mutation, coupled with receiver or `egress://` fencing and zero ambient worker write keys (`09`).
   - Unknown external outcomes block automatic replay across host loss and block blind operator retry until external receipt reconciliation completes.

## Verification & Evidence Boundaries

- **Automated single-host proofs (`P1`–`P3`):** Validate runtime ownership, seeded policy, five trust checks, multi-chunk bundle verification, lease-expiry stops, cross-host Class B records, and Cockpit recovery flows in deterministic local harnesses.
- **Two-Mac clean-machine gate (`P4`):** Exercises `01`–`06`, `09`–`10`, `MS04-07` missed-rotation recovery, and 2-node safe progress bounds from two clean Macs with only Paseo installed (`P0`/two-Mac gates open, distinct from externally provisioned `3fd2627` preview and other platforms).
- **Post-`P4` Step 2D (`V2`–`V7` / `P6`):** Validates bounded autonomous repair loops, 5-kind escalations, and `#55` Cockpit UI on live two-Mac topologies.
- **Decisive whole-host loss gate (separate):** Exercises simultaneous loss of creator, enrollment/control, sole original router, original Anchor, and milestone store across independent surviving peers (`08`) and is mandatory before claiming decentralized survivability.
