# ADR-0002: Dual-Protocol A2A 1.0 + MCP over `google/agentmesh`

- **Status:** Accepted
- **Date:** 2026-12-15
- **Related:** [PRD](../product/prd.md), [Architecture Design](../architecture/design.md)

## Context

`google/agentmesh` natively routes four service types across Noise-encrypted libp2p streams: `mcp`, `a2a`, `acp`, and `inference`. Paseo already ships a built-in Streamable HTTP MCP server (`http://127.0.0.1:6767/mcp`). We considered three ways to expose each Paseo node onto the mesh:
1. **Option A (Paseo `/mcp` only):** Point `agentmesh-node.yaml` directly at Paseo's built-in `/mcp` endpoint with zero custom server.
2. **Option B (A2A 1.0 only):** Expose only an A2A 1.0 endpoint.
3. **Option C (Dual-protocol plugin bridge: A2A 1.0 + MCP):** Run a plugin-owned loopback HTTP bridge serving both `a2a://paseo` (A2A 1.0) and `mcp://paseo` (Streamable HTTP MCP), while keeping Option A documented as the M0 zero-code smoke test.

## Decision

Adopt **Option C (Dual-Protocol A2A 1.0 + MCP)** via a plugin-owned loopback bridge (`127.0.0.1:<port>` + bearer token in `target_auth_path`):
- **A2A 1.0 (`a2a://paseo`)** serves as the universal, ecosystem-standard task delegation interface so non-Paseo A2A peers (such as `a2a-serve` ops experts, `a2a` CLI, or other frameworks) can discover and delegate async coding tasks to Paseo — and Paseo agents can call external A2A 1.0 peers through the same core client.
- **MCP (`mcp://paseo`)** provides fine-grained IDE-aware orchestration tools (project/worktree inspection, explicit worktree branching, `mesh_deliver_callback` for instant async wakeups, `mesh_respond_permission`, and opt-in `mesh_request_host_pairing`) that Paseo's built-in `/mcp` does not offer on its own.
- Local Paseo agents also receive `agentmesh-node mcp-stdio` (optional) so they can invoke arbitrary third-party MCP servers on the mesh directly.

## Consequences

- **Positive:** Full bidirectional interoperability with the broader A2A 1.0 and MCP ecosystems without sacrificing Paseo-grade worktree/callback/permission fidelity; enables strict plugin-level project allowlisting in front of Paseo's daemon SDK.
- **Negative:** Two static service entries must be declared in `agentmesh-node.yaml` (`type: mcp` and `type: a2a`) and kept in sync with the loopback bridge port and token file (mitigated via generated config + Doctor diagnostics).
