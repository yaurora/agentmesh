# ADR-0016 — Paseo-native mesh discovery, Git-fingerprint repositories, and agent teams

**Accepted · 2026-12-20 · Phase 1 (in progress): non-blocking Paseo-native node discovery and live remote capability inspection. Phases 2–3 (target): Git-fingerprint repository registry, global Member Library, `<repo>/.agentmesh/team.json`, Planner Agent auto-tailoring, and Orchestrator collaboration (not yet implemented or live-verified).**

Supersedes [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3`) and any managed-etcd voter architecture (such as `ADR-0015` on `spec/managed-raft`), and retires mandatory `google/agentmesh` Hub/Router startup blocking from [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md). Aligns [ADR-0008](0008-persistent-agent-teams.md) and [ADR-0009](0009-app-introduced-machines.md) with Paseo-native trust and discovery while preserving [ADR-0010](0010-machine-native-providers.md) (machine-native providers) and [ADR-0013](0013-mesh-product-boundary.md) (distributed execution scope).

## Context

Earlier iterations layered three heavy dependencies on top of Paseo for an owner's own machines:

1. Mandatory `google/agentmesh` Hub/Router startup blocking before nodes could discover peers or accept work.
2. Consensus quorum infrastructure (`etcd v3` over Tailscale mTLS in [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md), and managed-etcd voter variants such as `ADR-0015` on `spec/managed-raft`).
3. Extra owner-identity verification, manual pairing ceremonies, and parallel trust tiers alongside Paseo's existing authenticated host connections.

Those layers block plugin usability, add operational overhead, and duplicate trust that Paseo already establishes when an owner connects their own machines.

## Decision

### 1. Hard Product Boundary (Non-Negotiable)

Agent Mesh reuses Paseo's own authenticated connection and trust for the owner's machines. Never introduce extra owner-identity verification, manual pairing ceremonies, or extra trust tiers on top of Paseo.

Retain only two security boundaries:

- **AI-worker isolation:** agents never receive admin or sync keys.
- **Explicit per-repository node authorization:** only owner-authorized nodes may access or run tasks for a given repository.

### 2. No Hub, No `etcd` (Phase 1 in progress)

This decision supersedes [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3`) and any managed-etcd voter architecture (such as `ADR-0015` on `spec/managed-raft`), and retires mandatory `google/agentmesh` Hub/Router startup blocking from [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md).

Primary discovery, live remote capability inspection, and remote execution run natively on Paseo Connected Hosts (`paseo.hosts.list()` / `paseo.hosts.observe()` + `paseo.hosts.client(serverId)`) plus the Paseo App multi-host registry, with lightweight Ed25519 peer sync only when needed. No Hub, no `etcd`.

### 3. Git-Fingerprint Repository Registry (Phase 2 target)

- The normalized Git URL (`host/owner/repo`) is the cross-machine unique repository fingerprint.
- Users can add a Git URL or reference an existing local Git folder, explicitly authorize specific nodes, and view a Node × Directory mapping across machines.
- Missing repositories on authorized nodes are auto-cloned when dispatched.
- Local-only folders without a Git remote are bound as local-only with an editable Git remote field reserved; once filled, the plugin automatically initializes/attaches `origin` and promotes the repository to standard Git-managed sync.

### 4. Global Member Library, `.agentmesh/team.json`, and `paseo-agent-team`-Style Collaboration (Phase 3 target)

- **Global Member Library:** reusable member definitions storing `name`, `avatar`, `description`, `provider`/`model`/`mode`/`effort`, role workflow prompt, `skills`, `MCP`, and `plugins`.
- **Project team definition:** persisted in `<repo>/.agentmesh/team.json` as the primary cross-machine sync mechanism via Git.
- **Read-only Planner Agent:** launched via `paseo.agents.create` with `outputSchema`, a JSON example prompt, and a fence-tolerant JSON extraction fallback (following `paseo-agent-team`) to inspect the repository and auto-tailor each member's `ownedFolders` and instructions.
- **Orchestrator delegation:** delegates work to native Paseo role agents (`role=<name>`) across local and authorized remote Paseo Connected Hosts.

### 5. Honest Paseo `0.21.3` SDK Boundaries

Design strictly within installed Paseo `0.21.3` capabilities:

1. Plugins cannot export daemon passwords or relay keys to auto-call `paseo.hosts.add()`. App-only hosts aggregate while the Paseo App is open; headless, phone-off cross-host execution requires one-time linking in Paseo Connected Hosts.
2. Public `PaseoApi` does not expose `invokePluginRpc`.

## Implementation Scope

- **Phase 1 (in progress):** non-blocking Paseo-native node discovery and live remote capability inspection over Paseo Connected Hosts and the Paseo App multi-host registry.
- **Phase 2 (target — not yet implemented or live-verified):** Git-fingerprint repository registry, explicit per-repo node authorization UI, Node × Directory mapping, auto-clone on dispatch, and local-only remote promotion.
- **Phase 3 (target — not yet implemented or live-verified):** reusable global Member Library, `<repo>/.agentmesh/team.json` Git sync, read-only Planner Agent auto-tailoring, and Orchestrator delegation to native `role=<name>` agents across local and authorized remote Paseo Connected Hosts.

## Consequences

- Startup and node discovery no longer depend on running or reaching a `google/agentmesh` Hub/Router or an `etcd v3` voter quorum.
- Owners manage machines once inside Paseo without duplicate pairing ceremonies, while AI-worker isolation and explicit per-repository node authorization remain mandatory.
- Cross-host headless execution depends explicitly on one-time linking in Paseo Connected Hosts because Paseo `0.21.3` forbids plugins from exporting daemon passwords or relay keys or calling `invokePluginRpc`.
- Historical decisions and bodies in [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) and [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) remain preserved as context rather than deleted.
