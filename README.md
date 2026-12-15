# Agent Mesh Bridge (`agentmesh`)

Zero-trust, multi-machine agent orchestration for **Paseo** (with a reusable mesh core for future **Orca** and CLI adapters), built on [google/agentmesh](https://github.com/google/agentmesh).

> **Status:** The core and Paseo workspace support discovery and authenticated read-only MCP inspection. The plugin contributes a Mesh sidebar row and screen, the `mesh_discover_peers` tool and `mesh.status` and `mesh.peers` RPCs. Live Windows validation, standalone distribution and the other orchestration features below are pending.

## Local development

With Node.js 22.18+ and npm, run the following from the repository root. Tests use temporary Unix sockets and loopback listeners without a live mesh or Paseo daemon.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

`npm run build` emits the core package. Create an `AgentMeshClient` with `{ dataDir }` for the platform default or `{ dataDir, transport: "tcp", port: 8080 }` for loopback mTLS. Use `await client.refresh()` for one refresh or `client.start()` and `client.stop()` for polling. Read `client.snapshot()` synchronously. A ready snapshot includes local identity and peer labels on both transports.

Windows defaults to loopback mTLS. Configure the node with its server certificate, server key, trusted client CA and API token. Supply `mesh-ca.pem`, `mesh-client.pem`, `mesh-client-key.pem` and `api-token` in the client's data directory. See [file permissions and listener requirements](docs/architecture/design.md#31-local-agentmesh-node-client-agentmeshclient). Tests generate their own temporary credentials.

The plugin reads the daemon's `AGENTMESH_DATA_DIR` or the platform's default `agentmesh` configuration directory. The host settings can override the platform transport and node data directory. Run `npm run build` before running a single Seam 2 test with `node --test test/paseo/server.test.mjs` or `node --test test/paseo/client.test.mjs`. Standalone plugin packaging is tracked in #16.

The plugin listens at `http://127.0.0.1:6780/mcp`. Configure the node's `target_auth_path` to point to `$PASEO_HOME/plugins/agentmesh/bridge.token` (default home `~/.paseo`). Keep its contents private. Host settings start with an empty `allowedProjectIds` list. See [inspection and settings](docs/architecture/design.md#33-read-only-mcp-inspection-5) for defaults and failure behavior. The Settings screen and config generator are tracked in #6.

## What this project builds

1. **Reusable Mesh Core (`@agentmesh/core`)** — Host-agnostic client for `agentmesh-node` (`agentmesh.sock` / TCP), peer/service discovery, bidirectional **A2A 1.0** + **MCP** bridge servers, durable async task tracking, completion callbacks, and a `HostRuntimeAdapter` contract.
2. **Paseo Plugin (`@agentmesh/paseo`, v1 target)** — Turns every Paseo daemon into an authenticated peer on a `google/agentmesh` network:
   - Injects mesh tools (`defineAgentTool`), `agentmesh-node mcp-stdio`, and optional `agentmesh-node wrap --` LLM gateway routing via `agent.open.before`.
   - Exposes local Paseo projects, worktrees, and agents over `a2a://` and `mcp://` with async completion wakeups and permission forwarding.
   - Adds a cross-platform **Mesh** screen and peer topology UI (Desktop, Web, Mobile).
   - Supports **hybrid native Paseo host pairing** over Tailscale or Paseo's E2EE relay (`paseo.hosts.add`) via a policy-gated mesh handshake.
3. **Future Adapters (v2+)** — An Orca `trusted-worker` adapter (`@agentmesh/orca`) and standalone CLI adapters built on the same `HostRuntimeAdapter` seam.

## Documentation map

- [Product Requirements Document (PRD)](docs/product/prd.md) — Goals, non-goals, user journeys, functional/non-functional requirements, and phased milestones.
- [Architecture & Technical Design](docs/architecture/design.md) — System topology, wire protocols, `HostRuntimeAdapter` contracts, Paseo plugin wiring, failure modes, and security model.
- [Architecture Decision Records](docs/adr/)
  - [ADR-0001: Reusable Mesh Core & HostRuntimeAdapter Boundary](docs/adr/0001-reusable-mesh-core-and-adapter-boundary.md)
  - [ADR-0002: Dual-Protocol A2A 1.0 + MCP over Agent Mesh](docs/adr/0002-dual-protocol-a2a-and-mcp-over-agentmesh.md)
  - [ADR-0003: Hybrid Native Paseo Host Pairing over Tailscale & Relay](docs/adr/0003-hybrid-paseo-host-pairing-over-tailscale-and-relay.md)
  - [ADR-0004: One discovery contract across daemon platforms](docs/adr/0004-cross-platform-discovery.md)
- [Agent Context (`AGENTS.md`)](AGENTS.md) — Repo navigation and working rules for coding agents (Antigravity, Codex).
