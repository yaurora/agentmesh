# Glossary

**Plugin boundary.** [ADR-0017](docs/adr/0017-mesh-only-plugin.md) limits Agent Mesh in Paseo to machine connections, capabilities, access and authorized task transport. Team terms below describe the caller's domain and historical core records.

Agent Mesh runs individual tasks and optional persistent teams across one owner's machines. These terms separate discovery, project access and execution authority.

## Language

### Machines

**Mesh machine**:
A machine available to Agent Mesh. Under [ADR-0016](docs/adr/0016-paseo-native-mesh-and-agent-teams.md), Paseo authenticates the owner's hosts. A resolved `serverId` identifies a Paseo host across views. Names and registration handles cannot substitute for it. Project access, execution and external writes require their own grants.
_Avoid_: Peer (for this meaning), connected machine, trusted machine

**Daemon-linked and App-only**:
A daemon-linked host has a registration on the selected daemon. Its background route can be offline or disabled even while the App sees the same host. An App-only host is visible through a mounted App view without a matching daemon registration. Neither observation authorizes work.

**Capability manifest**:
What a mesh machine declares it can offer: providers and models, tools, skills, hardware and the repositories it has bound.
_Avoid_: Labels, profile

**Enrollment**:
Admission of a node to a Google AgentMesh network. The node proves possession of its key and receives a credential bound to that key. [Enrollment](docs/specs/mesh/02-discovery-enrollment.md) applies to that transport. Paseo-native discovery uses Paseo's existing authenticated connection.

### Teams

**Team**:
A persistent group of team members that outlives any single run and can be assigned to several projects. See [ADR-0008](docs/adr/0008-persistent-agent-teams.md).
_Avoid_: Crew, squad

**Team member**:
One role identity on a team, with its own instructions, memory and report line, that can run several sessions at once.
_Avoid_: Agent (for this meaning), role session

**Lead**:
The team member that receives the goal, assigns tasks and reviews results. Leading grants no execution authority.
The [Paseo-native Orchestrator](docs/specs/paseo-native-mesh.md) delegates tasks to role sessions. A role label alone never identifies an authorized attempt.

**Session**:
One running agent acting for a team member on one machine with one provider, working in its own worktree.
_Avoid_: Instance, worker (for this meaning)

**Placement**:
The rule that decides which mesh machines may run a team member's sessions: pinned machines or matching capabilities.
_Avoid_: Scheduling, routing

**Project**:
A durable scope for a repository, its instructions and its grants. Each participating machine binds the repository ID to its own local checkout.

**Goal**:
The outcome the user wants from a project and the criteria used to accept it. The goal survives changes to the machines and sessions carrying out the work.

**Run**:
One goal on one project carried out by a team, approved against a specific revision of that team.
_Avoid_: Job, mission

**Task**:
A unit of work in a run with dependencies, acceptance criteria and a permitted write scope. Its identity survives reassignment.

**Attempt**:
One authorized execution or verification of a task by a specific worker. A replacement attempt has its own identity and authority. Both attempts remain in the task history.

### Repositories

**Repository ID**:
For Git-managed projects, the normalized fingerprint of a validated Git remote. A local-only folder has an opaque `local/<id>` until promotion. Matching an ID never grants access.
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

**Recoverable checkpoint**:
A specific progress revision whose context, Git history and required artifacts have been validated for independent [restoration](docs/specs/mesh/07-checkpoints-replication.md). Protection against losing one host requires durable copies on at least two independent physical machines. Recovery says nothing about whether the revision passed verification.

**Assignment proposal**:
A team-state record suggesting who should perform a task. Competing proposals coexist until resolved and never authorize work.
_Avoid_: Assignment, claim

### Authority

**Repository node authorization**:
The owner's permitted operations for a repository on a specific node. Sharing read access alone cannot start a worker. The receiver enforces current permissions even when a sender has an older copy.

**Execution authority**:
Permission to perform a specific action within an approved scope. It does not follow from access to team records or from a report line.

**Execution grant**:
The record that confers execution authority for one task, issued by the protected authority for that run or scope.
_Avoid_: Approval, assignment

**Offline candidate** (target):
Work produced in isolation under a separate, bounded [local authorization](docs/specs/mesh/08-failover-rejoin.md). It conveys no task ownership and must be rechecked before it can become an accepted result. The original protected attempt still stops at lease expiry.

**Protected-run replica**:
A copy of one protected run held outside its coordinator so an authorized successor can take over. It carries no authority by itself. See [ADR-0005](docs/adr/0005-exclusive-coordinator-succession.md).
_Avoid_: Replica (unqualified), backup

### Delivery network (ADR-0012 target)

**Three-Plane Architecture**:
The separation of responsibilities across **Plane 1** (`google/agentmesh` zero-trust multi-device network and `agentmesh-one` NAT-piercing relay/control plane), **Plane 2** (`@agentmesh/core` managing progress, replicas and protected decisions), and **Plane 3** (pluggable autonomous organization strategies such as Persistent Agent Teams and the Paseo Cockpit UI). See [ADR-0012](docs/adr/0012-delivery-anchor-and-autonomous-failover.md).

**Delivery Anchor**:
The authority for exclusive run decisions under [ADR-0005](docs/adr/0005-exclusive-coordinator-succession.md). Today one service holds the ledger, leases, Git milestones and artifacts. The target allows that responsibility to move between authorized hosts while preserving one decision history. Possession of a checkpoint alone grants no authority. See [ADR-0012](docs/adr/0012-delivery-anchor-and-autonomous-failover.md).
_Avoid_: Paseo app hub, single-laptop coordinator

**Fencing Epoch**:
A generation number that increases when ownership changes. Receivers reject stale attempts even when the previous worker reconnects. A current epoch is necessary for an authoritative milestone or an external write. It does not grant approval by itself.
_Avoid_: Lease timeout alone

**Class A / Class B Effects**:
**Class A** covers isolated coding, builds, tests and reviews in a sandbox or worktree with attempt-scoped Git refs. Automatic reassignment requires a valid decision by the run authority and an eligible worker. **Class B** covers externally visible writes such as PRs, merges and deployments. These require separate approval, a current epoch, short-lived Biscuit credentials and enforcement of the `egress://` policy.
_Avoid_: Unscoped side effects
