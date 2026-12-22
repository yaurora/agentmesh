# ADR-0008 — Persistent agent teams across machines

**Superseded for the Paseo plugin.** [ADR-0017](0017-mesh-only-plugin.md) removes team management and replication from the plugin. This record documents the earlier core strategy.

**Accepted · 2026-12-16 · Design target, not implemented.**

**Boundary with [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) (2026-12-17, Phases 1–3 target; not yet implemented on `9237b84`):** Persistent Agent Teams live in Plane 3 as the first pluggable autonomous organization strategy over Plane 2's delivery network, not as a hard-coupled requirement of the delivery kernel.

## Context

A team exists today only inside one run: each member is a single machine and an optional provider, created for one goal on one project. Memory, skills and reporting relationships cannot outlive that goal, and the same team cannot work on several projects. The [`paseo-agent-team`](https://github.com/gyuha/paseo-agent-team) plugin keeps a team as a JSON file in one repository and runs every role in one shared checkout on one host. That makes the definition portable through Git but ties the team to a single project and machine.

## Options considered

- **Team inside each run (current).** Simple, but nothing persists between goals.
- **Team file in each repository.** Versioned with the code and readable by agents without the plugin. A team assigned to several projects would need copies that drift apart, and member placement across machines does not belong in a repository.
- **Team in replicated team state, project instructions in the repository.** The team follows the owner's machines; how to work on a given repository travels with that repository.

## Decision

A team is a persistent entity stored as [team state](0007-distributed-team-state.md) on the owner's [mesh machines](0009-app-introduced-machines.md). It holds members, the lead and report lines, process, tools, skills, memory and project assignments. One team can be assigned to many projects.

A team member is one identity that can run many sessions at once on different machines, each with its own provider and model. All sessions share the member's memory, report line and task queue; each task runs in exactly one session. A member either pins specific machines or is placed automatically on any machine whose declared capabilities meet its requirements. Settings a member leaves unset come from the machine running the session.

Per-project instructions such as folder ownership and repository-specific guidance live in the repository, so they travel with the code through Git. A run is one goal on one project carried out by a team. It records the team revision it was approved with. Run approval, execution grants, reservations and ownership stay under [ADR-0005](0005-exclusive-coordinator-succession.md) and the [#41 contract](../specs/cross-session-coordination.md); a report line grants no authority.

## Consequences

- Teams survive across goals and projects, and editing a team is an ordinary team-state write that any mesh machine can make.
- Two sources must be combined at launch: the team definition and the repository's project instructions. Precedence and conflicts need explicit rules.
- A team edit during a run affects new runs or requires plan re-review; it never silently changes approved work.
- Placement and capability matching become core responsibilities, and every dispatch must re-check what the receiving machine actually offers.
- Today's run-scoped teams migrate to teams created implicitly for each run. `paseo-agent-team` files can be imported but are not kept in sync.
