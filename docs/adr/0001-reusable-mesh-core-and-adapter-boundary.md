# ADR-0001: Reusable Mesh Core & `HostRuntimeAdapter` Boundary

- **Status:** Accepted
- **Date:** 2026-12-15
- **Related:** [PRD](../product/prd.md), [Architecture Design](../architecture/design.md)

## Context

We are building a `google/agentmesh`-powered multi-machine agent orchestration plugin targeting **Paseo first**, with a likely follow-on adapter for **Orca** (and potentially headless CLI coding agents). Putting `google/agentmesh` HTTP/Unix-socket logic, A2A 1.0 protocol handling, MCP bridge servers, and durable async task correlation directly inside Paseo's `index.server.ts` would couple all mesh semantics to `@getpaseo/plugin` and force a rewrite for Orca or standalone hosts.

## Decision

Split the codebase into:
1. **`packages/mesh-core` (`@agentmesh/core`)** — Pure TypeScript package with zero imports from `@getpaseo/plugin`, React Native, or Orca. Owns `AgentMeshClient`, the inbound/outbound A2A 1.0 and MCP bridges, durable task correlation (`MeshTaskStore`), callback/reconciliation logic, and the `HostRuntimeAdapter` interface.
2. **`packages/paseo-plugin` (`@agentmesh/paseo`)** — Thin Paseo daemon + React Native UI adapter implementing `HostRuntimeAdapter` over `context.paseo`, lifecycle hooks, `defineAgentTool`, and Paseo UI surfaces.
3. **`packages/orca-plugin` (`@agentmesh/orca`, deferred to M4)** — Future Orca `trusted-worker` adapter implementing the same `HostRuntimeAdapter` contract over `orca.host.call(...)`.

## Consequences

- **Positive:** `@agentmesh/core` can be tested deterministically with an in-memory mock `HostRuntimeAdapter` without a live Paseo daemon; Paseo and future Orca nodes automatically speak the exact same A2A 1.0 + MCP wire schema; protocol fixes benefit every host adapter at once.
- **Negative:** Requires maintaining a clean, minimal adapter boundary and avoiding Paseo-specific shortcuts inside `mesh-core`. Optional capabilities (such as Paseo's native hybrid host pairing) must be modeled as explicit optional methods on `HostRuntimeAdapter` rather than assumed globally.
