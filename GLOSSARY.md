# Glossary

Agent Mesh runs persistent agent teams across one owner's machines. These terms separate machines, teams, what a team records and what may actually be done.

## Language

### Machines

**Mesh machine**:
A Paseo host running Agent Mesh that a Paseo app has introduced to the owner's other hosts. Adding a host to the app is the only trust decision. See [ADR-0009](docs/adr/0009-app-introduced-machines.md).
_Avoid_: Peer (for this meaning), connected machine, trusted machine

**Capability manifest**:
What a mesh machine declares it can offer: providers and models, tools, skills, hardware and the repositories it has bound.
_Avoid_: Labels, profile

### Teams

**Team**:
A persistent group of team members that outlives any single run and can be assigned to several projects. See [ADR-0008](docs/adr/0008-persistent-agent-teams.md).
_Avoid_: Crew, squad

**Team member**:
One role identity on a team, with its own instructions, memory and report line, that can run several sessions at once.
_Avoid_: Agent (for this meaning), role session

**Lead**:
The team member that receives the goal, assigns tasks and reviews results. Leading grants no execution authority.
_Avoid_: Orchestrator, manager

**Session**:
One running agent acting for a team member on one machine with one provider, working in its own worktree.
_Avoid_: Instance, worker (for this meaning)

**Placement**:
The rule that decides which mesh machines may run a team member's sessions: pinned machines or matching capabilities.
_Avoid_: Scheduling, routing

**Run**:
One goal on one project carried out by a team, approved against a specific revision of that team.
_Avoid_: Job, mission

### Repositories

**Repository ID**:
The machine-independent identity of a project, taken from its normalized Git remote rather than its local path.
_Avoid_: Project path, project name

**Project instructions**:
Repository-specific guidance and folder ownership for a team's members, kept in the repository so they travel with the code.
_Avoid_: Team file

### Team records

**Team state**:
The durable records shared by a team across sessions and machines, such as team definitions, memory, evidence and assignment proposals. Mesh machines can update them independently. See [ADR-0007](docs/adr/0007-distributed-team-state.md).

**Team-state replica**:
One mesh machine's copy of the team state it holds, which it can update while disconnected.
_Avoid_: Replica (unqualified), mirror

**Assignment proposal**:
A team-state record suggesting who should perform a task. Competing proposals coexist until resolved and never authorize work.
_Avoid_: Assignment, claim

### Authority

**Execution authority**:
Permission to perform a specific action within an approved scope. It does not follow from access to team records or from a report line.

**Execution grant**:
The record that confers execution authority for one task, issued by the protected authority for that run or scope.
_Avoid_: Approval, assignment

**Protected-run replica**:
A copy of one protected run held outside its coordinator so an authorized successor can take over. It carries no authority by itself. See [ADR-0005](docs/adr/0005-exclusive-coordinator-succession.md).
_Avoid_: Replica (unqualified), backup

### Delivery network (ADR-0012 target)

**Three-Plane Architecture**:
The separation of responsibilities across **Plane 1** (`google/agentmesh` zero-trust multi-device network and `agentmesh-one` NAT-piercing relay/control plane), **Plane 2** (`@agentmesh/core` and the Always-On Delivery Anchor managing goals, leases, fencing epochs, milestone Git refs, and artifacts), and **Plane 3** (pluggable autonomous organization strategies such as Persistent Agent Teams and the Paseo Cockpit UI). See [ADR-0012](docs/adr/0012-delivery-anchor-and-autonomous-failover.md).

**Delivery Anchor**:
A lightweight, always-on authoritative service (co-located with `agentmesh-one`) that realizes [ADR-0005](docs/adr/0005-exclusive-coordinator-succession.md) outside volatile laptops, holding Goals, Runs, Tasks, Attempts, heartbeat leases, monotonic fencing epochs, off-device Git staging refs (`refs/agentmesh/<run>/<task>/<attempt>`), and `<512 KiB` SHA-256 artifact chunks. See [ADR-0012](docs/adr/0012-delivery-anchor-and-autonomous-failover.md).
_Avoid_: Paseo app hub, single-laptop coordinator

**Fencing Epoch**:
A monotonically increasing generation number maintained by the Delivery Anchor per run/task lease. Only the attempt bound to the current epoch may execute Class B mutations or commit authoritative milestones; stale attempts returning after partition are rejected automatically.
_Avoid_: Lease timeout alone

**Class A / Class B Effects**:
Explicit partitioning of execution effects by reversibility: **Class A effects** cover safe, worktree/sandbox-isolated coding, builds, tests, and reviews that push continuously to attempt-scoped Git refs and fail over automatically on lease expiry; **Class B effects** cover irreversible or external mutations (PRs, merges, deployments, external writes) strictly gated by the current Anchor epoch, short-lived Biscuit credentials, and `egress://` policy.
_Avoid_: Unscoped side effects
