# ADR-0013 — Agent Mesh owns distributed execution

**Accepted · 2026-12-19**

## Context

Repository Delivery combined project knowledge, milestone assessment and distributed execution in one plugin. A project can change its requirements or tools without needing a new execution network. Running an authorized task on a peer should also work without a project standard or a persistent team.

## Decision

Agent Mesh owns discovery, identity, trust, capability matching, delegation, coordination, execution isolation, communication, checkpoints, recovery and the return of artifacts and execution evidence. Under [ADR-0017](0017-mesh-only-plugin.md), the caller owns all team organization outside the plugin. A single authorized delegation requires neither a team nor SpecWeft.

SpecWeft owns SDLC semantics. Its scope includes project standards, the requirements graph, change impact, task context compilation and the applicability of evidence to a requirement. A caller can supply task inputs, constraints and checks directly. No SpecWeft installation or integration is assumed.

Mesh enforces authorization and the supplied execution gates. It records what ran, on which attempt and revision, and with what result. It stops affected operations when required authority or evidence is missing. A passing run alone cannot establish project readiness or confer publication rights.

For example, when a selection limit changes from five to ten, SpecWeft identifies the obsolete assertion and required boundary checks. Mesh can run those checks on an eligible machine and return the results for the tested commit. SpecWeft evaluates whether those results cover the changed requirement.

## Consequences

This narrows the product scope of [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md). The Anchor retains execution authority, exclusive leases, failover, verification of supplied checks and external-effect fencing. A recovery milestone records saved work. A project milestone describes an SDLC deliverable.

Remove Repository Delivery, milestone scanning and drafting, engineering memory, delivery metrics, release preparation and incident handling from Mesh. The separate SDLC repository owns those workflows. Mesh exposes task execution and evidence through the existing Paseo workspace. There is no automatic transfer of user data or dependency on the other repository.

Existing data stays on disk. Historical project plans can be inspected and canceled. Reject approval, dispatch and recovery of those plans and reject retired draft requests. Read the legacy operation journal only to prevent replay. An unresolved write blocks dependent work until the original operation is reconciled. This change grants no deployment authority.
