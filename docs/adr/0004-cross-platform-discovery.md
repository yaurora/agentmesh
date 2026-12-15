# ADR-0004 — One discovery contract across daemon platforms

- **Status:** Accepted
- **Date:** 2026-12-15
- **Scope:** Local discovery in [#2](https://github.com/yaurora/agentmesh/issues/2), Paseo consumption in [#4](https://github.com/yaurora/agentmesh/issues/4) and setup in [#6](https://github.com/yaurora/agentmesh/issues/6)

## Context

Routing by team, repository or hardware depends on labels verified by the local mesh node. The [upstream node API](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/node-api.md) returns service advertisements over bearer-authenticated TCP but restricts local identity and peer evidence to an owner-only Unix socket or verified mutual TLS. Treating advertisements alone as ready would make the same query mean different things on different hosts.

## Decision

**Every ready discovery result carries a local peer ID and verified labels for every returned peer.** The service types, filters and failure semantics are identical on macOS, Linux and Windows. The daemon host determines the transport. The device displaying Paseo has no role in that choice.

- **Core (#2)** owns the authenticated connection and publishes complete snapshots. macOS and Linux default to the owner-only Unix socket. Windows and explicit TCP use loopback mutual TLS plus the mesh API token. Mutual TLS establishes the trusted transport required for evidence. The token preserves the bridge's existing API authentication contract. Never downgrade authentication, retry on another transport or infer labels from advertisements.
- **Paseo (#4)** consumes the snapshot through the server adapter. Tools, RPCs and views distinguish unavailable discovery from a successful query with no matches. They never handle certificate material or implement OS-specific routing. A mesh failure leaves ordinary local session opening available and never redirects a mesh task to local execution.
- **Setup (#6)** guides the operator through listener configuration and credential installation. The operator or their existing certificate authority issues and rotates certificates. Doctor checks permissions, connectivity, authentication and evidence access, and reports corrective actions without disclosing secrets. The plugin does not hold a CA signing key or replace trust roots automatically.

## Consequences

TCP requires a configured listener and local credentials before discovery can succeed. Zero-config discovery means enrolled hosts need no manual peer list. Operators still establish local trust. See [architecture §3.1](../architecture/design.md#31-local-agentmesh-node-client-agentmeshclient) for the file and wire contract.

This decision covers the core's connection **to** the local node. The reverse connection to the plugin bridge uses [ADR-0002](0002-dual-protocol-a2a-and-mcp-over-agentmesh.md)'s separate bridge token. Peer discovery does not authenticate an inbound task or authorize native pairing. The [M0 spike](https://github.com/yaurora/agentmesh/issues/3) verifies what caller identity reaches that bridge.

For acceptance, exercise the same successful filters and fail-closed behavior on both transports. Verify the Windows listener and ACLs on a real Windows daemon. Track execution status in the [PRD](../product/prd.md#2-current-implementation-status-vs-target-scope).
