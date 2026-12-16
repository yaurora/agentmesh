# Glossary

Agent Mesh coordinates agent teams across independently owned machines. These terms separate what a team records from what a machine may do.

## Language

### Team records

**Team state**:
The durable records shared by an agent team across sessions and machines, such as evidence and assignment proposals. Authorized members can update them independently. See [ADR-0007](docs/adr/0007-distributed-team-state.md).

**Team-state replica**:
One member's copy of the team state it is permitted to hold, which it can update while disconnected.
_Avoid_: Replica (unqualified), mirror

**Roster**:
The owner-signed list of team members, their roles and the record scopes each may hold.
_Avoid_: Member list, allowlist

**Assignment proposal**:
A team-state record suggesting who should perform a task. Competing proposals coexist until resolved and never authorize work.
_Avoid_: Assignment, claim

### Authority

**Execution authority**:
Permission to perform a specific action within an approved scope. It does not follow from access to team records.

**Execution grant**:
The record that confers execution authority for one task, issued by the protected authority for that run or scope.
_Avoid_: Approval, assignment

**Protected-run replica**:
A copy of one protected run held outside its coordinator so an authorized successor can take over. It carries no authority by itself. See [ADR-0005](docs/adr/0005-exclusive-coordinator-succession.md).
_Avoid_: Replica (unqualified), backup
