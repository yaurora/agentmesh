# ADR-0017 — Mesh is the sole responsibility of the Paseo plugin

**Accepted · 2026-12-22**

## Decision

The product owner removed Agent Team from the plugin. The plugin owns machine discovery, connection state, identity, capability inspection, access enforcement and transport for an authorized task and its result. The caller owns the people or agents involved, their organization, assignment strategy and planning. SDLC decisions remain outside Mesh under [ADR-0013](0013-mesh-product-boundary.md).

[Paseo Native](0016-paseo-native-mesh-and-agent-teams.md) stays the default. An open App connection and a saved daemon route have different lifetimes. Deduplicate them by verified server ID, display the selected route and keep the receiver's grants authoritative. Missing identity, a disabled route, a failed capability check or a denial must never authorize execution or trigger a transport switch.

## Rationale

A machine can serve more than one caller. Requiring a roster, reporting structure or project team file to discover or use it duplicates the caller's responsibilities. Removing those decisions also keeps discovery independent of team storage and signing keys.

## Consequences

- The plugin has no Teams destination, member library, templates, organizational graph, planner, team RPCs, team replication or import/export workflow. It does not read or write `.agentmesh/team.json`. It no longer offers `mesh_plan_run`, `mesh_propose_run` or `mesh_bind_a2a`. There is no replacement team API.
- Native opens Machines and offers Settings as the only other tab. The owner removed Overview because it repeated the host list with less detail than Machines. The open app can inspect existing connections. Headless discovery uses only the selected daemon's directory. Native repository access and standalone dispatch are separate [targets](../specs/paseo-native-mesh.md).
- A ready Google AgentMesh integration adds Tasks for projects, access, execution and existing decision links. It retains its own identity, access checks, single-task transport and evidence. History and existing execution controls remain available under their original authorization. New manual submissions contain one assignment with no roster or dependencies. A multi-assignment request fails before planning.
- Preserve existing data, grants, receipts and fences. The plugin neither migrates nor deletes team records. The core can still interpret earlier runs. Its historical organization code is outside the plugin's product surface.

This supersedes the Paseo team strategy in [ADR-0008](0008-persistent-agent-teams.md), plugin team-state replication in [ADR-0007](0007-distributed-team-state.md), the optional Teams surface in ADR-0013 and the team portions of ADR-0016 §4 and PN-03.1–3. All unrelated transport and authorization decisions stand.
