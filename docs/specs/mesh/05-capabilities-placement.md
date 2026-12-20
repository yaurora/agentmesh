# 05 — Capabilities, Filtering & Receiving-Side Placement (`MS05`)

[Modular Map](README.md) · [PRD §4 FR-10.2/10.4/10.6](../../product/prd.md#fr-10--persistent-agent-teams-across-one-owners-machines-target-plane-3-strategy) · [ADR-0010](../../adr/0010-machine-native-providers.md)

## Responsibilities

- Filter eligible candidate peers strictly by live freshness, project/repo grant (`03`), execution consent (`03`), required runtime/tools, and verified unattended machine-native provider availability ([ADR-0010](../../adr/0010-machine-native-providers.md)).
- Rank filtered peers deterministically while honoring operator pinned placement vs. automatic placement.
- Disallow silent fallback from an unavailable or unconfigured requested provider to another unapproved model or external provider.
- Require **receiving-side authorization and capability recheck** on the target host immediately before spawning or resuming any task attempt.

## Actors, Inputs & Resulting Information

- **Actors:** Delivery Authority / Team Coordinator (Plane 3), Candidate Worker Hosts, Target Verifier Hosts.
- **Inputs:** Fresh worker capability snapshots, project/execution consent bundle (`03`), pinned host/provider preferences, task requirements.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `CapabilitySnapshot`: peer identity, role suitability, available local native providers, tool/SDK tags, last heartbeat freshness stamp, live busy/idle load.
  - `PlacementDecision`: `pinned` vs. `automatic` mode, ordered filtered candidate list, selected peer and native provider, explicit rejection reasons for excluded peers.

## Happy Path

1. Authority filters online peers whose heartbeat freshness, [Check 3 & 4 grants](03-pairing-access.md), repository bindings, and native providers satisfy the task's requirements.
2. Under `automatic` placement, authority selects the highest-ranked idle candidate and records why other peers ranked lower or were excluded. Under `pinned` placement, only the pinned host/provider qualifies.
3. Upon receiving dispatch, the target host performs an independent **receiving-side recheck** (caller authentication, non-revoked trust checks, fresh local provider readiness, and isolated worktree availability) before launching execution ([06](06-project-execution.md)).

## Denial, Outage & Recovery

- **No unapproved provider fallback:** If a pinned or required local provider (such as Claude, Codex, Gemini, or local runtime) is absent, unauthenticated, or offline on candidate hosts, placement fails closed or pauses for operator choice without substituting an unapproved provider.
- **Receiving-side rejection overrides upstream ranking:** Even if authority dispatches an attempt based on slightly older catalog state, a receiving host whose execution consent was revoked, native provider logged out, or disk/repo scope mismatches rejects the dispatch fail closed.
- **Pinned scarcity stops safely:** When a pinned peer goes offline or lacks fresh heartbeats, automatic rerouting to unpinned hosts never occurs without operator policy allowing automatic failover.

## Module Handoff

Hands verified peer and provider placement (`MS05`) to [06 — Project, Team, Plan & Local Execution](06-project-execution.md).

### Local implementation boundary · 2026-12-20

After inspection, re-evaluate current discovery and eligibility. An owner choosing a member in a project assignment must be using the current team revision. Choosing a preferred executor moves it to the front of the ordered list and preserves all other choices and model constraints. Automatic clears the preference list. Filter by member placement and allowed executors before committing the run. Reject a member-specific override that cannot be checked by the worker. At the receiver, repeat the identity, project and execution checks before creating a workspace and again at native launch after provider lookup. Unknown provider availability blocks launch. A definite refusal before launch releases preparation capacity. An uncertain launch retains it.

## Acceptance Cases

- **`MS05-01` (`positive` — Filtered automatic placement selects fresh authorized peer):** Multiple enrolled peers exist, only one holds fresh heartbeat, project access, execution consent, and matching native provider -> automatic placement selects that peer and records exclusion reasons for others.
- **`MS05-02` (`negative` — Stale or unconsented peer excluded from placement):** Peer exceeds heartbeat freshness threshold OR lacks Check 3/Check 4 grants -> excluded from placement candidates even if idle.
- **`MS05-03` (`positive` — Pinned placement honors target host strictly):** Operator pins execution to Machine A -> task runs only on verified Machine A and records pinned attribution.
- **`MS05-04` (`negative` — Pinned peer unavailable does not silently migrate):** Pinned peer is offline or lacks required native provider -> dispatch blocks with clear recovery reason without silently switching to another peer or unapproved provider.
- **`MS05-05` (`negative` — Unapproved provider substitution rejected):** Required machine-native provider is unavailable on candidate peer -> host refuses substitution by an unapproved fallback model/provider ([ADR-0010](../../adr/0010-machine-native-providers.md)).
- **`MS05-06` (`negative` — Receiving-side recheck blocks stale dispatch):** Authority dispatches an attempt just as the target host loses local provider auth or revokes Check 4 consent -> target host rejects launch at receiving-side recheck with zero workspace or process side effects.
