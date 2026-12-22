# 10 — Cockpit & Lifecycle Views (`MS10`)

**Scope amendment · 2026-12-22.** [ADR-0017](../../adr/0017-mesh-only-plugin.md) retires team organization, replication and the Teams UI for the Paseo plugin. Keep the earlier design as historical context. Applicable task safeguards remain in force.

[Modular Map](README.md) · [PRD §4 FR-5.3](../../product/prd.md#fr-5-paseo-plugin-integration--cross-platform-ui) · [PRD §4 FR-9.5](../../product/prd.md#fr-9--teams-and-continuity-across-machines-post-release)

## Responsibilities

- Open Machines first. Render Machines and Settings, with Tasks between them for a ready execution network, responsively across wide desktop screens and compact mobile screens using portable React Native primitives.
- In Settings under **About Agent Mesh**, show the selected host’s installed and offered Git revisions separately from the running source build. Clear stale offers on a failed recheck, label the status unknown and direct the owner to Paseo’s **Settings → Plugins** for approval ([PA-07](../acceptance.md)).
- Show every run's live trajectory, current durability state (`saved`, `synced`, `recoverable`, `verified`, `delivered`), plain-language failure/pause reason, and concrete actionable next step (recovery guidance on runtime, policy, router, lease, or verification blockers).
- Keep Cockpit strictly free of secret material (tokens, private keys, `.env` secrets, raw internal IPs).
- Preserve remote delivery progress, inbox items, and pending reviews transparently when Paseo Desktop or Mobile closes and reopens.
- Communicate honest host-topology expectations across `1`-node, `2`-node, and multi-host topologies without overpromising unavailable failover (*[ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 `etcd v3` cohort is historical and superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md)*).

### Task-scoped recovery evidence

The signed goal snapshot can carry optional `recovery` evidence for a matching Class A task. A majority read and a confirmed independent restore answer separate questions. Neither establishes route availability or executor eligibility. Reject a foreign task ID. Missing evidence leaves recovery unconfirmed. After disconnection, label the snapshot as historical and withhold live recovery claims until a fresh authorized read. Exercise wide and compact layouts.

### Phone continuity

Machines shows Paseo hosts directly even if the optional network fails. Show the selected daemon’s registrations separately from the verified map. Display a safe daemon name alongside the observation time. If the list exceeds 128 hosts, show the displayed and total counts. Distinguish online, unreachable from this daemon, connecting, disabled and connection error. **Refresh hosts** rechecks only the directory. On failure hide old rows and show unknown. A successful empty read shows that this daemon has no registrations. Do not offer connection, project or task actions on these rows.

When the selected daemon is reachable, distinguish registered host presence, the execution route, authorized task state and current takeover readiness in existing surfaces. Show the observation source and age. Withhold protected details on lost authorization. Closing the phone must not interrupt an authorized attempt. On return, reconcile the original task before permitting another start. See the [owner workflow checks](../acceptance.md#owner-workflow-review).

## Actors, Inputs & Resulting Information

- **Actors:** Operator (Desktop/Web/Mobile), Cockpit State Presenter.
- **Inputs:** Goal trajectory snapshots, durability stage states (`07`), router/roaming health (`04`), offline/active candidate branches (`08`), 5-kind escalation tickets (`09`), runtime/enrollment status (`01`–`03`).
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `CockpitSurfaceState`: active tab (`Machines`, optional `Tasks`, `Settings`), layout breakpoint (`wide` vs. `compact`), sanitized run summaries, pending escalation badges.
  - `ActionableDiagnosticCard`: human-readable status, plain cause reason, concrete UI recovery action (zero manual terminal hints), non-secret redacted detail reference.
  - `CandidateComparisonView`: side-by-side active epoch branch vs. rejoined pre-authorized offline candidate branch (`08`) with verification status and explicit promotion/discard choices.

## Happy Path

1. Normal user installs `@agentmesh/paseo` only and opens Paseo (`Cockpit` default tab) on desktop or mobile. Automatic ordinary-PC local private network prep and `LOCAL ONLY` loopback readiness appear with zero terminal/manual steps, while pairing, project, and execution consent remain explicit.
2. As work advances across machines, Cockpit displays `saved` -> `synced` -> `recoverable` -> `verified` -> `delivered` progress, worker/verifier attribution (`different_peer` vs. `same_peer_fresh_worktree`), and multi-chunk verification evidence previews.
3. Operator closes the Paseo app mid-run while remote/surviving peers continue authorized work, reopens Paseo later from desktop or mobile, and inspects the preserved run, five-kind Exception Inbox, and one-click recovery or Class B approval prompts.

## Denial, Outage & Recovery

- **Actionable failure recovery UI:** Every `MS01`–`MS09` block (digest mismatch, unseeded policy, zero routers `503`, sole-Anchor `502`, third-party outage, unauthenticated key/network substitution, missing execution consent, `budget_exhausted`, `unknown_result_blocked`) renders plain-language status, cause, and concrete next step inside the UI without manual daemon/key/terminal instructions.
- **Topology honesty (`1`, `2`, `3+` hosts):**
  - *`1` node:* Local task runs with local worktree checks, explicit `saved` state only, and visible warning that no cross-host recovery exists.
  - *`2` nodes:* Supports distinct-peer verification (`09`) and Class A continuity when authoritative storage survives on the unaffected host, while warning truthfully that two-host partitions cannot prove exclusive autonomous takeover if the host holding creator/authority disappears.
  - *`3+` hosts:* Automatic Class A takeover stays blocked fail closed unless exclusive decision authority, restore-eligible independent data, an eligible executor, a verified route, and elapsed grace all hold. *(Historical note: [ADR-0014](../../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 `etcd v3` voter cohort was superseded by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md); no `etcd` cluster is mandated.)*
- **Zero secret surface:** Sanitized inspection renders digests, lengths, redacted refs, and public peer labels only.

## Module Handoff

Terminal human cockpit boundary covering visual control, escalation decisions, and candidate review over `MS01`–`MS09`.

### Local implementation boundary · 2026-12-20

Replace closed task and Anchor subscriptions with bounded retry delays. Retry Connection also replaces the stream. On reconnect an equal revision can restore the last confirmed snapshot. A lower revision or retired stream cannot unlock actions. Show an unconfirmed lead notification, the Anchor observation time and missing whole-host recovery evidence. Reopening a simulated client covers rendering only.

## Acceptance Cases

- **`MS10-01` (`positive` — Runtime-specific tabs adapt across wide and compact viewports):** `Machines`, optional `Tasks` and `Settings` render legible navigation, KPIs, trajectories, and evidence drawers on both desktop wide viewports and mobile compact viewports using portable primitives.
- **`MS10-02` (`positive` — Every surfaced blocker displays status, reason, and next action):** Simulated failures across digest check, zero routers (`503`), third-party control/router outage, missing execution consent, and verification budget limit each render human-readable status, plain failure cause, and direct UI recovery action with zero terminal instructions. On compact and wide screens, a blocked discovery shows its reason and **Open settings** in Machines. Hide **Add a machine** while blocked. For `EXTERNAL_PROFILE_UNVERIFIED`, **Run checks** reports the specific failing profile binding or token-recovery eligibility check without exposing private paths, addresses, or secrets. For [a missing bridge token](01-runtime.md), show **Restore bridge token** only if automatic creation failed on an eligible stopped follower or verified LaunchAgent host. Keep token creation distinct from verified connection.
- **`MS10-03` (`negative` — Raw secrets and internal host IPs never appear in Cockpit UI):** Inspected notifications, Settings cards, evidence drawers, and logs strip private keys, join tokens, `.env` secrets, prompt injection payloads, and raw non-documentation internal IPs.
- **`MS10-04` (`positive` — Close and reopen preserves live run and inbox):** Operator closes Paseo during active multi-host work or pending escalations -> reopening Paseo restores exact goal trajectory, durability states, and unresolved escalations without dropping remote tasks.
- **`MS10-05` (`positive` — Honest `1` / `2` / `3+` topology capabilities displayed):** UI shows exact recovery bounds across single-host (`saved` only), two-host (no split-partition auto-takeover), and multi-survivor setups without overclaiming unavailable failover.
- **`MS10-06` (`negative` — `recoverable` copy cannot pose as `verified` or trigger `delivered` badge):** Run reaching cross-domain `recoverable` replication renders `recoverable` distinctly and forbids displaying `verified` or `delivered` until independent checks and delivery complete.
- **`MS10-07` (`positive` — Rejoined offline candidate and active candidate both appear for review):** When future offline candidate execution finishes and reconnects after another worker progressed (`08`), Cockpit renders both branches clearly for explicit reauthorization, verification, and promotion choice.
