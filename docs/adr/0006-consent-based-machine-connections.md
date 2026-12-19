# ADR-0006 — Consent-based machine connections

- **Status** — Accepted and implemented. To be superseded by [ADR-0009](0009-app-introduced-machines.md), which makes adding a host to the Paseo app the only trust decision.
- **Date** — 2026-12-16
- **Scope** — Connecting two Paseo hosts on one mesh, choosing what each shares and admitting inbound requests. Mesh enrollment and native Paseo pairing are out of scope.

## Context

The first live connection between two Macs needed hand-edited node attenuation, a hub policy posted with the admin token and four diagnostic steps in the Machines inspector. Two static layers decided who could call the Paseo service, but neither knew about the operator handshake in `peer-links.json`. Meanwhile the bridge admitted any authenticated caller to every project in the host-wide allowlist. Connecting a machine was therefore both too hard for an owner and too coarse once done.

## Decision

1. **Mesh policy routes, operators authorize.** The mesh grants Paseo hosts a route to each other's Paseo MCP service once, when the mesh is created. Generated node configs carry no per-peer attenuation. Each change to who may work on a machine is an operator decision recorded by the plugin on that machine.
2. **The bridge admits only accepted machines.** The node replaces `X-Peer-Id` with the authenticated caller, as verified on two Macs. For a remote caller, inspection, task, recovery, callback and A2A operations require a relationship this host has accepted (`accepted` or `mutual`). An unaccepted caller can only list tools and use `mesh_peer_trust`. On a configured receiver, a bearer-only readiness probe cannot inspect project data. A trusted node must supply the authenticated caller. Standalone static test bridges retain their explicit allowlist. Missing or revoked consent fails closed with 403.
3. **One request covers both directions at one trust level.** The requester chooses **Ask before each task** or **Run tasks without asking** and sends a single offer. Accepting applies that level on both machines. Each machine enforces its own copy, so either owner can lower their side, disconnect or revoke without the other. Raising the level requires a new connection.
4. **Shared projects belong to the pair.** Each machine chooses which of its own projects it shares with each connected machine. One pair can share five projects and another ten. Inbound admission checks the caller's set. **Run tasks without asking** allows Codex Full Access only in that set, after a fresh reverse proof on every launch.
5. **Suggestions without disclosure.** The offer carries salted SHA-256 fingerprints of the requester's normalized Git remotes. The salt is the sorted pair of peer IDs. The recipient computes the same fingerprints for its own projects and preselects matches. Remote names and paths are never sent before acceptance.
6. **Plain operations.** `connect` checks the route and sends the offer in one action. `approve` sends an `accept` operation that the requester applies immediately to its outgoing request. A remote withdrawal is recorded as **Declined**, **Withdrawn** or **Revoked** from the recipient's point of view. An offer from a peer declined in the last ten minutes gets a reply that records nothing, and the requester reports a recent decline rather than a policy failure. Each transition can raise a Paseo notification.

## Consequences

- Connecting needs no terminal, config file or admin token after the mesh exists.
- Security moves from static infrastructure policy to bilateral operator consent enforced at each receiver. A compromised mesh member gains only the ability to request a connection.
- The host-wide `allowedProjectIds` no longer admits remote callers. It remains for local lead functions such as result review and is unioned with per-pair shares for those checks.
- Existing relationships keep their decisions. Their former Full Access projects become their shared projects, and their level becomes **Run tasks without asking** when that list was non-empty.
- A peer running an older plugin rejects the new offer fields. Both hosts must be updated together.
- Joining a mesh still requires manual enrollment. A one-step create and join flow is separate work.
