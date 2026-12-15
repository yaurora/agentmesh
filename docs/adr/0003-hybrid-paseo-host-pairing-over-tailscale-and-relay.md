# ADR-0003: Hybrid Native Paseo Host Pairing over Tailscale & Paseo Relay

- **Status:** Accepted
- **Date:** 2026-12-15
- **Related:** [PRD](../product/prd.md), [Architecture Design](../architecture/design.md)

## Context

`google/agentmesh` solves zero-trust peer discovery, NAT traversal, OIDC/Biscuit identity, and MCP/A2A routing, **but** it does not carry raw TCP/WebSocket tunnels for Paseo's native daemon protocol, and Paseo's plugin SDK (`client.hosts.add`) only supports Paseo's built-in transports (TCP, `ws://`/`wss://`, SSH, and Paseo's E2EE relay). Without a native Paseo host connection, operators cannot open remote `<AgentChat>` streams, native diff viewers, or terminal tabs inside Paseo Desktop/Mobile for mesh-discovered machines.

We considered three options:
1. **Option A (Mesh-only UI):** Never pair native Paseo hosts; render all remote activity only inside custom plugin screens.
2. **Option B (Advertise Paseo URLs/offers in `agentmesh` discovery metadata):** Put Tailscale URLs or Paseo relay offer URLs into `agentmesh-node.yaml` labels/descriptions.
3. **Option C (Policy-gated hybrid pairing over the mesh):** Keep native pairing opt-in (`off` by default). When authorized, exchange a Tailscale endpoint or freshly generated Paseo E2EE relay offer (`paseo daemon pair --relay --json`) through an authenticated, policy-gated `mesh_request_host_pairing` RPC, then register the peer via `context.paseo.hosts.add(...)` with identity pinning.

## Decision

Adopt **Option C (Policy-Gated Hybrid Pairing)**:
- Use `google/agentmesh` as the zero-trust discovery, identity, and A2A/MCP orchestration layer for all peers.
- Never place Paseo pairing offers, passwords, or tokens in `agentmesh` labels, Agent Cards, or service descriptions.
- Expose an opt-in, policy-gated `mesh_request_host_pairing` MCP tool that verifies the caller's mesh identity/role before returning a Tailscale direct URL or a fresh Paseo E2EE relay offer.
- Default to `off`. Require authenticated peer forwarding (#3) and fresh peer evidence. In `manual-approval`, the operator saves specific peer IDs until revoked. In `tailscale-trusted-roles`, allow verified matching roles only over the configured Tailscale endpoint. Restrict explicit relay opt-in to manual approval.
- Register the peer on the calling daemon via `context.paseo.hosts.add({ connection, label, metadata: { "agentmesh.peerId": peerId }, sourceKey: "agentmesh:" + peerId })`, preserving Paseo's server-ID pinning (`replaceIdentity` never set automatically).

## Consequences

- **Positive:** Gives operators one-click access to Paseo's full native IDE experience (diffs, `<AgentChat>`, terminals) for trusted Paseo peers while preserving `google/agentmesh` for zero-trust discovery, NAT-traversing A2A/MCP delegation, and non-Paseo interop. Zero credential exposure in discovery metadata.
- **Negative:** Native IDE features require either a shared Tailscale tailnet or Paseo's E2EE relay to be enabled on the target machine; pure-mesh A2A/MCP delegation continues to work even when native pairing is disabled or unreachable.
