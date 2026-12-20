# ADR-0002: Dual-Protocol A2A 1.0 + MCP over `google/agentmesh`

- **Status:** Accepted
- **Date:** 2026-12-15
- **Related:** [PRD](../product/prd.md), [Architecture Design](../architecture/design.md)

## Context

`google/agentmesh` supports five discoverable service types (`mcp`, `a2a`, `acp`, `inference` and `egress`). This decision covers the two protocols published by the Paseo bridge. Paseo ships a built-in Streamable HTTP MCP server. [M0 testing](../architecture/design.md#two-mac-relay-validation) confirmed the authenticated route on 0.21.3 is `/mcp/agents`. We considered three ways to expose each Paseo node onto the mesh:
1. **Option A (Paseo MCP only):** Point `agentmesh-node.yaml` directly at Paseo's built-in MCP endpoint with zero custom server.
2. **Option B (A2A 1.0 only):** Expose only an A2A 1.0 endpoint.
3. **Option C (Dual-protocol plugin bridge: A2A 1.0 + MCP):** Run a plugin-owned loopback HTTP bridge serving both `a2a://paseo-a2a` (A2A 1.0) and `mcp://paseo` (Streamable HTTP MCP), while keeping Option A documented as the M0 zero-code smoke test.

## Decision

Adopt **Option C (Dual-Protocol A2A 1.0 + MCP)** via a plugin-owned loopback bridge (`127.0.0.1:<port>` + bearer token in `target_auth_path`):
- **A2A 1.0 (`a2a://paseo-a2a`)** serves as the universal, ecosystem-standard task delegation interface so non-Paseo A2A peers (such as `a2a-serve` ops experts, `a2a` CLI, or other frameworks) can discover and delegate async coding tasks to Paseo — and Paseo agents can call external A2A 1.0 peers through the same core client.
- **MCP (`mcp://paseo`)** provides fine-grained IDE-aware orchestration tools (project/worktree inspection, explicit worktree branching, `mesh_deliver_callback` for instant async wakeups, `mesh_respond_permission`, and opt-in `mesh_request_host_pairing`) that Paseo's built-in MCP server does not offer on its own.
- Use distinct service names because [the node permits one type per name](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/node-config.md#services). The inbound Agent Card advertises JSON-RPC. The outbound client accepts rewritten JSON-RPC and HTTP+JSON interfaces.
- Both backend routes require the bridge bearer. Before publishing task operations, verify that the node replaces any supplied `X-Peer-Id` with the authenticated caller ID on both routes (#3). A missing local bearer blocks discovery for an existing dedicated profile. The plugin [restores its own local bearer](../architecture/design.md#persistent-two-mac-discovery) automatically only on an eligible stopped follower or a stopped host with the verified dedicated `io.github.yaurora.agentmesh.node` LaunchAgent (without taking over the LaunchAgent job). This supersedes mandatory confirmation for an absent file because startup otherwise waits indefinitely for manual intervention. A failed write permits an explicit retry. The repair preserves peer identity, enrollment and grants.
- Local Paseo agents also receive `agentmesh-node mcp-stdio` (optional) so they can invoke arbitrary third-party MCP servers on the mesh directly.

## Consequences

- **Positive:** Full bidirectional interoperability with the broader A2A 1.0 and MCP ecosystems without sacrificing Paseo-grade worktree/callback/permission fidelity; enables strict plugin-level project allowlisting in front of Paseo's daemon SDK.
- **Negative:** Two static service entries must be declared in `agentmesh-node.yaml` (`type: mcp` and `type: a2a`) and kept in sync with the loopback bridge port and token file (mitigated via generated config + Doctor diagnostics).
