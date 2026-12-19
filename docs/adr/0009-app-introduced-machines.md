# ADR-0009 — Machines introduced by the Paseo app

**Accepted · 2026-12-16 · Design target, not implemented. Supersedes [ADR-0006](0006-consent-based-machine-connections.md) once delivered. Scope amended by [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) (2026-12-17, Phases 1–3 target).**

Paseo app introduction provides fast-path machine pairing for already-enrolled Paseo hosts, not an exclusive discovery wall or enrollment mechanism: under [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md), Plane 2 also admits non-Paseo `acp://` headless workers and `a2a://` experts on the owner's `google/agentmesh`. [ADR-0011](0011-hub-free-paseo-collaboration.md) was rejected and superseded by [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md). App introduction establishes machine relationship only; it cannot enroll a host or approve a first project or task ([PRD FR-8.3](../product/prd.md#fr-8-setup-config-generation--diagnostics)).

## Context

[ADR-0006](0006-consent-based-machine-connections.md) connects machines through a Connect request, acceptance by the other owner, a trust level and per-machine project sharing. For one person's machines that repeats a decision already made: adding a host to the Paseo app gives the app full control of that daemon, including running agents. The [`paseo-mesh`](https://github.com/jtsang4/paseo-mesh) plugin shows that the plugin installations of every host in one app share a JavaScript runtime and can reach each other's hosts through a registry on `globalThis`. It also copies daemon passwords and relay keys between hosts, which this design avoids.

## Decision

1. **Adding a host to the app establishes the machine relationship only.** A *mesh machine* is an already-enrolled host running this plugin that a Paseo app has introduced to the other mesh machines it holds. There is no extra machine-level connect, accept, trust screen, or per-machine trust tier between hosts in the same app, and a host someone else added to your app counts the same as your own. App introduction cannot itself enroll a node into `google/agentmesh`, replace pre-enrolled or external nodes, or approve a particular first project or task ([PRD FR-8.3](../product/prd.md#fr-8-setup-config-generation--diagnostics)).
2. **Introduction exchanges identities, never credentials.** Each plugin installation in the app registers itself in a registry on `globalThis`. The installation for one host reads another host's mesh peer ID and Paseo server ID through that host's own plugin RPC, then asks both hosts to record each other. Both hosts confirm the peer IDs with the existing mesh challenge. No daemon password, relay key or pairing link leaves its host.
3. **Fallback with supported APIs only.** If the registry is unavailable, a host matches app hosts from `useHosts()` against mesh peers that report the same server ID and sends an introduction request. The other host raises a Paseo notification in the same app; opening it calls that host's own RPC to accept. A peer that only claims a server ID cannot produce that notification in the user's app.
4. **The bridge admits only mesh machines.** Remote inspection, task, recovery, callback and A2A operations require the authenticated caller to be a mesh machine on the receiving host. Anything else fails closed with an actionable error. Local callers are unchanged.
5. **No discovery beyond the introduced set (Paseo fast path).** Machines owned by other people remain neither listed nor connectable. For Paseo app hosts, AgentMesh discovery surfaces app-introduced mesh machines; under the [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) amendment (Phases 1–3 target), Plane 2 additionally admits non-Paseo `acp://` headless workers and `a2a://` experts enrolled on the owner's `google/agentmesh`.
6. **Removal is explicit.** Removing a machine in Machines applies to every reachable mesh machine and is retained so an offline machine learns of it on next contact. Removing a host from one app does not remove it from the mesh, because different apps can list different hosts.

### Receiver grants during migration · 2026-12-20

A verified introduction establishes membership only. Project visibility, permission to start work and Class B approval are separate decisions. Store the execution subset on the receiving installation. Require a live approved project and explicit execution grant for new work and restore. A legacy share can narrow access. A new introduction cannot inherit execution from that legacy share. Legacy-only pairs remain under ADR-0006 until migrated. Retained removal evidence suppresses retired requests. A local reset permits only a fresh introduction with empty grants.

## Consequences

- No extra machine-level trust screen or tap is needed for already-enrolled machines the app holds; introduction establishes only the machine relationship and never performs mesh enrollment. The first introduction requires the app to be open with both hosts online, and a headless machine must be added to the app first.
- Once related, mesh machines do not gain automatic permission for a particular first project or task: explicit first-use project and execution approval ([PRD FR-8.3](../product/prd.md#fr-8-setup-config-generation--diagnostics)), run approval, provider permission prompts, and per-member launch modes govern execution, with no machine-level trust level.
- The registry depends on undocumented app behavior. Introduction reports when it is unavailable and uses the notification fallback; existing mesh machines keep working.
- Phone apps should work because no stored host list is read, but this is unverified.
- ADR-0006's offers, trust levels, per-pair shares and repository fingerprints are removed once this ships. Relationships between hosts in the same app become mesh machines; their trust levels and shares are discarded.
- Cross-owner meshes and the Platform/DevOps persona are out of scope. Native host pairing ([ADR-0003](0003-hybrid-paseo-host-pairing-over-tailscale-and-relay.md)) is unnecessary for introduced machines; retiring it is a separate decision.
