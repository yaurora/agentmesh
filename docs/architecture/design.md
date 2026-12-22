# Architecture & Technical Design — Agent Mesh Bridge (`agentmesh`)

- **Status:** Target architecture for M1–M4; local discovery contract accepted in [ADR-0004](../adr/0004-cross-platform-discovery.md). Phase 1 Always-On Delivery Anchor ([ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md), [§4.6](#46-three-plane-architecture--always-on-delivery-anchor-adr-0012-target), `16` Anchor tools) is live two-Mac Step 1D verified at `44a2300` ([evidence](#step-1d-live-two-mac-chaos-evidence-2026-12-17)); Phase 2 (`#82`–`#84`, `19` Anchor tools, D1–D4) is implemented locally on `3fd2627` without live two-Mac sign-off (`V2–V7` and `#55` pending); Phase 3 remains target architecture. Clean-machine zero-terminal onboarding ([§4.7](#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target), `P0`–`P4`) sequences ahead of live `V2–V7` / `P6`.
- **Canonical PRD:** [docs/product/prd.md](../product/prd.md)
- **Verification:** [Product acceptance and BDD](../specs/acceptance.md) separates harness, live, visual and future transport requirements.
- **Key Decisions:** [ADR-0001](../adr/0001-reusable-mesh-core-and-adapter-boundary.md), [ADR-0002](../adr/0002-dual-protocol-a2a-and-mcp-over-agentmesh.md), [ADR-0003](../adr/0003-hybrid-paseo-host-pairing-over-tailscale-and-relay.md), [ADR-0004](../adr/0004-cross-platform-discovery.md), [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md), [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md)
- **Last Updated:** 2026-12-20

**Execution boundary.** [ADR-0013](../adr/0013-mesh-product-boundary.md) applies to all three planes. Callers supply task intent, inputs, constraints and checks. Mesh resolves eligible peers under local policy, coordinates attempts and reports artifacts, errors and revision-bound results. SpecWeft owns the project graph, impact analysis, context compilation and assessment of evidence against requirements. No dependency on a running SDLC service is required.

**Paseo-native path ([ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md), [spec](../specs/paseo-native-mesh.md)).** For the owner's Paseo-connected machines, [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) supersedes [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3`) and retires mandatory `google/agentmesh` Hub/Router startup blocking: no Hub, no `etcd`, and no fallback to terminals, prompts, or undocumented RPCs. It reuses Paseo's authenticated host connection without extra owner verification, manual pairing ceremonies, or extra trust tiers, retaining only AI-worker isolation and receiver-authoritative per-repository `read` vs. `execute` authorization (revocation blocks retries and open sessions). Phase 1 (`PN-01`: non-blocking Paseo Connected Hosts + App registry discovery and capability inspection) is implemented and locally verified at `637eaa1` (`42` focused pass; `676` full pass / `11` skipped; `@live` multi-machine pending). Phases 2–3 (`PN-02`–`PN-04`) remain approved targets (see [proposed remote Git design](owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02) and [loopback hook probe](owner-workflow.md#reproducible-evidence)). Standalone single-task delegation requires no team ([ADR-0013](../adr/0013-mesh-product-boundary.md)), while non-Paseo `acp://`/`a2a://` peers stay on the separate `google/agentmesh` transport documented in §1–§4.

**Startup boundary · 2026-12-22.** Paseo Native is the default across Windows, Linux, Docker and macOS. The server registers the directory handler independently. After reading host settings, the bridge exits before probing any Google profile unless explicitly selected under [PN-01](../specs/paseo-native-mesh.md). Native status, tool discovery and diagnostics read the caller’s directory. Only the capability view opens eligible routed clients. The native UI never treats a Paseo server ID as a Google peer or a repository grant. A failed optional connection is diagnosed separately and cannot replace the directory. This avoids startup failures from unrelated credential checks and bridge binds.

**Foreground discovery.** The host picker mounts a selected installation. In 0.1.6, counting other mounted screens underreported the App directory. Overview and Machines now subscribe to `useHosts()` and merge those rows with `mesh.paseo-nodes` by `serverId`. An online App-only row borrows `getPaseoClient(serverId)`, checks the target’s self ID, then reads providers and project count. This uses the authenticated connection in the open App. The client never sends the App directory to the server. Matching daemon links retain their own status, permissions and capabilities, including denial or loss of the route. See [PN-01](../specs/paseo-native-mesh.md#24-app-multi-host-registry-clientapp-nodests).

---

## Architecture review before merge

For every confirmed requirement, revision or decision, keep the [PRD](../product/prd.md#maintaining-the-requirements), [specifications](../specs/acceptance.md#reviewing-a-change) and design consistent. Record the affected boundaries, contracts and failure behavior here. Update the relevant ADR when a decision changes and identify what it supersedes.

Compare the proposed change against current `main` and accepted ADRs. A conflict blocks both merge and cleanup even if tests pass and the owner has approved the work. Cite the conflicting rule and propose a compatible change or request an explicit architecture decision. Once resolved, recheck the affected behavior and follow the [branch completion rules](../../AGENTS.md#requirements-and-branch-completion). Only `main` publishes to `paseo-plugin`.

## Owner workflow review

**Integrated implementation, 2026-12-20.** [Module evidence and limits](../specs/mesh/README.md#implementation-in-progress) track the refactor. [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md#owner-workflow-enforcement) records the execution boundary. Paseo supplies directory facts. The receiving Mesh host checks the authenticated caller's live project scope again at each native creation. The execution subset is explicit for introduced machines and disappears with the project share. Team edits publish in revision-checked batches after an atomic file replacement. The coordinator journals dispatch before launch and commits a result before notification. An ambiguous launch or notification never authorizes another effect. Worker and verifier timers independently cap lease life. The mobile projection cannot promote a checkpoint or elect a writer.

A trusted route, a current authority decision, an independently restorable revision and an eligible worker must all be present for automatic whole-host takeover. The current plugin has a pinned Anchor and lacks the production decision and restore receipts for that claim. Losing the worker while the Anchor survives and losing the Anchor host are separate tests.

The [simplification priority](../product/prd.md#simplification-priority) precedes additional feature work. The [dependency review and proposed module map](owner-workflow.md) examine the cost of tying diagnostics to the execution channel. Keep host presence, verified service discovery, grants and lease ownership distinct. The [Connected Hosts review](owner-workflow.md#what-connected-hosts-already-provides) covers one-hop routing and repeated workspace creation on the same target. Neither proves safe transfer of execution authority. The transport in §1 and the authority rules in §4.6 remain in force. A green install workflow cannot establish real task continuity.

**Independent Paseo presence.** [The first read-only slice](owner-workflow.md#first-implementation-boundary) uses the existing server handler’s Paseo context. The host list stays available during a bridge outage. Reading a registration performs no routing, remote query, admission, pairing or dispatch. Return the total count and the first 128 registrations to bound the response. Disclose any omitted rows. Directory read failures and invalid responses have distinct sanitized RPC errors. Both hide stale rows and remain separate from a successful empty list and from failures of Mesh discovery.

## 1. High-Level Topology

The Google service topology below describes the optional integration. The primary Paseo Native route uses the authenticated daemon and App directory as defined in [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md).

The [product redesign](../specs/mesh-team-redesign.md) introduces a [continuity target](#44-continuity-across-machines) above this transport. A working route between hosts does not establish that a task, its context or its coordinator can move.

**Hub-free Paseo target (Rejected / Superseded by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md), 2026-12-17).** [ADR-0011](../adr/0011-hub-free-paseo-collaboration.md) proposed forwarding signed operations between two host-bound plugin installations through an open app, and was rejected for the product architecture because closing the Paseo app/laptop stops delivery and app-only transport excludes non-Paseo headless/Linux/GPU machines. The Google transport below remains the implemented path on `9237b84`, and [§4.6](#46-three-plane-architecture--always-on-delivery-anchor-adr-0012-target) defines the Always-On Delivery Anchor target for Phases 1–3.

**#59 trial, archived.** The [HF-01 fixture](../../test/paseo/hf01/) (`b35fade65f06eca6`) is a diagnostic plugin, not a shipping transport or membership mechanism. In the 2026-12-17 live lab observation across two arm64 Macs running Paseo Desktop `0.21.3` (remote Mac A over Paseo E2EE relay with the trial screen open; local Mac B with the trial screen never opened), Cycle 1 (first connection) passed in `1,271 ms` and Cycle 2 (Mac B plugin reload) passed in `1,522 ms`; reconnect, route replacement, `0.21.5`, and mobile remained untested. The spike implementation (`envelope.ts`, `receiver.ts` durable deduplication, `machines.ts` removal tombstones) is archived on local branch `archive/hub-free-spike` for selective reuse in Plane 2 of [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md).

**Current transport.** Each machine runs its local coding-agent IDE daemon (v1: **Paseo**) alongside a local `agentmesh-node` connected to a `google/agentmesh` control plane and router (`agentmesh-one`, or dedicated `agentmesh-control-plane` + `agentmesh-router`).

```mermaid
flowchart LR
  subgraph NodeA["Machine A - Laptop"]
    PaseoA["Paseo Daemon + Plugin"]
    BridgeA["Plugin Loopback Bridge\n127.0.0.1 MCP + A2A 1.0"]
    AMNodeA["agentmesh-node\nagentmesh.sock / :8080"]
    AgentA["Local Agent\nClaude / Codex / Gemini / Agy"]
    AgentA -->|"defineAgentTool / mcp-stdio"| AMNodeA
    AgentA -->|"Paseo tools"| PaseoA
    PaseoA -->|"Unix socket or loopback mTLS + token"| AMNodeA
    AMNodeA -->|"target_url + Bearer"| BridgeA
    BridgeA -->|"Paseo SDK"| PaseoA
  end

  subgraph Mesh["google/agentmesh Control Plane + Router"]
    CP["Control Plane + Router\nOIDC, Biscuits, Datalog, Noise libp2p"]
  end

  subgraph NodeB["Machine B - Build or GPU Box"]
    AMNodeB["agentmesh-node\nlabels: os=linux, gpu=rtx4090"]
    BridgeB["Plugin Loopback Bridge\n127.0.0.1 MCP + A2A 1.0"]
    PaseoB["Paseo Daemon + Plugin"]
    AgentB["Remote Worker Agent\nisolated git worktree"]
    AMNodeB -->|"target_url + Bearer"| BridgeB
    BridgeB -->|"Paseo SDK"| PaseoB
    PaseoB --> AgentB
  end

  subgraph External["Machine C - External Peer"]
    AMNodeC["agentmesh-node"]
    A2AExt["a2a-serve Expert or\nFuture Orca Node"]
    AMNodeC --> A2AExt
  end

  AMNodeA <-->|"Noise libp2p direct or relay"| CP
  CP <-->|"Noise libp2p direct or relay"| AMNodeB
  CP <-->|"Noise libp2p direct or relay"| AMNodeC
  PaseoA -.->|"Optional Hybrid Native Link\nTailscale or Paseo E2EE Relay"| PaseoB
```

### Plane Separation

1. **Identity, Discovery & Policy Plane (`google/agentmesh`):** Handles OIDC/bootstrap enrollment, short-lived signed Biscuits, Datalog policies (`allowed_publish`, `allowed_labels`, `attenuation`, `require_task_scope`), NAT traversal (direct Noise-encrypted libp2p or router relay), and service discovery (`GET /mesh/service/discover`).
2. **Bidirectional Orchestration Plane (`@agentmesh/core` over `mcp://` and `a2a://`):** Runs as a loopback HTTP service behind `agentmesh-node` on each machine. Translates authenticated mesh calls into host runtime actions via `HostRuntimeAdapter`, correlates async tasks durably, and pushes completion/permission callbacks across the mesh.
3. **Optional Native IDE Data Plane (Hybrid Paseo Pairing):** When explicitly promoted by an operator (or trusted-role policy), a policy-gated mesh RPC exchanges a Tailscale address or ephemeral Paseo E2EE relay offer and registers the peer via `paseo.hosts.add(...)` — unlocking native diffs, `<AgentChat>`, and terminals without weakening zero-trust discovery.

For the v2 Three-Plane Architecture & Always-On Delivery Anchor target (Phases 1–3 under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)), see [§4.6](#46-three-plane-architecture--always-on-delivery-anchor-adr-0012-target).

---

## 2. Planned Repository & Package Layout

*Target layout for M1+. See the [PRD](../product/prd.md#2-current-implementation-status-vs-target-scope) for implementation status.*

```text
agentmesh/
├── AGENTS.md
├── README.md
├── docs/
│   ├── product/prd.md
│   ├── architecture/design.md
│   └── adr/
├── packages/
│   ├── mesh-core/                 # @agentmesh/core (zero IDE-specific imports)
│   │   ├── src/
│   │   │   ├── client/            # AgentMeshClient (Unix socket / loopback HTTPS with mTLS)
│   │   │   ├── adapter/           # HostRuntimeAdapter interface + normalized domain types
│   │   │   ├── mcp/               # Inbound Streamable HTTP MCP bridge + outbound MCP caller
│   │   │   ├── a2a/               # Inbound A2A 1.0 server (card, tasks, SSE) + outbound A2A client
│   │   │   ├── tasks/             # Durable MeshTaskStore + callback delivery + reconciliation loop
│   │   │   └── config/            # agentmesh-node.yaml generator + doctor checks
│   │   └── test/                  # Contract tests with mock HostRuntimeAdapter
│   ├── paseo-plugin/              # @agentmesh/paseo (Paseo >=0.21.3 trusted plugin)
│   │   ├── paseo-plugin.json      # Manifest (id, name, description, media, requirements.paseo)
│   │   ├── OVERVIEW.md            # Registry listing page (plain facts, no install commands)
│   │   ├── index.server.ts        # Daemon subprocess entry (hooks, RPCs, bridge lifecycle)
│   │   ├── index.client.tsx       # React Native UI entry (Desktop/Web/iOS/Android)
│   │   ├── server/                # PaseoRuntimeAdapter, agent tools, hybrid host pairing
│   │   ├── client/                # Mesh screen, sidebar row, workspace panel, settings, web.ts
│   │   └── shared/                # Zod RPC/subscription/settings contracts (runtime-neutral)
│   └── orca-plugin/               # @agentmesh/orca (M4 / v2+ trusted-worker adapter)
```

### Standalone packaging

**Strict dependency & Paseo packaging rules:**
- `packages/mesh-core` MUST NEVER import `@getpaseo/plugin`, React Native, or Orca APIs. Adapters depend inward on `packages/mesh-core`.
- Inside `packages/paseo-plugin/`, Paseo enforces hard runtime bundle isolation: `client/` compiles only into the app bundle (importing strictly host-provided modules: `@getpaseo/plugin`, `/client`, `/client/ui`, `@tanstack/react-query`, `react`, `react/jsx-runtime`, `react-native`, `zod`; no `node:*` or DOM lib outside `client/web.ts`), `server/` compiles only into the daemon bundle, `shared/` contains only Zod contracts and plain values, and **no code modules may live at the plugin root** outside `index.client.tsx` and `index.server.ts`.
- `npm run package:paseo` stages `dist/paseo/` with a server entry re-exporting `server/agentmesh.js`, a bundled core and runtime dependencies, host-provided SDK modules, client/shared sources and `npm-shrinkwrap.json`. Install the staged package independently with `npm ci --omit=dev --ignore-scripts`.
- For #56, use an empty candidate directory **outside** the checkout if the default output is installed. After typecheck, run `node scripts/package-paseo.mjs CANDIDATE`. Keep that directory unchanged. Record a UTC ISO timestamp immediately before the authorized install or reload in an isolated home. Run `node scripts/verify-paseo.mjs CANDIDATE PASEO_HOME TIMESTAMP`. This read-only check uses the selected daemon version, running plugin path and latest build marker since that timestamp. A missing or malformed record is unknown; unknown and mismatch both exit nonzero. Do not reuse an earlier startup window.
- The generated server entry logs the source HEAD (with `-dirty` when applicable), package version and SHA-256 of the sorted relative-path/file-digest inventory. Verification recomputes the candidate and installed inventories, excluding the generated entry (checked separately byte for byte), npm’s local `node_modules` and the root Git metadata directory. The digest identifies a trusted standalone package. It supplies neither a signature nor evidence of functional readiness.
- The public `paseo-plugin` branch carries the staged distribution at its root with a history independent of the source checkout. On 2026-12-16, a fresh Paseo daemon installed `https://github.com/yaurora/agentmesh.git` from the default branch and reported Git revision `7b7fe05` (source `c08e0a6`) running with a loopback listener. This verifies package acquisition and startup. Remote service publication follows the deployment gate for issue #3 below.
- Because Paseo ignores monorepo workspace aliases outside the plugin folder on standalone Git (`git:owner/repo:packages/paseo-plugin`) or npm installs, release distributions MUST ship `@agentmesh/core` either as a locked production dependency (`npm-shrinkwrap.json` for npm; committed `package-lock.json` + manifest `"build": [["npm", "ci", "--omit=dev", "--ignore-scripts"]]` for Git) or bundled into `packages/paseo-plugin/server/`.
- **Per-host status (PO-10).** Agent Mesh settings calls the read-only `mesh.plugin-update` RPC on demand. It shows the bundled source revision and version separately from the distribution commits returned by [Paseo](https://paseo.sh/docs/plugins.md). The server checks the running Git installation and previews the default HEAD with `paseo plugin update agentmesh --check` in the same Paseo home. Missing or inconsistent evidence gives an unknown result. Paseo owns source trust and per-host approval.
- **Release checks (PA-07).** Every push to `main` automatically starts the release. The read-only job in [publish-paseo.yml](../../.github/workflows/publish-paseo.yml) runs `npm ci --ignore-scripts`, `npm run typecheck`, `npm test` and `bash scripts/check-paseo-release.sh ABSOLUTE_EMPTY_CANDIDATE`. The script needs Git, Python 3 for a real terminal prompt and Paseo CLI 0.21.3. A disposable Git clone stages the candidate on the current public default branch. Only the isolated test environment redirects the canonical URL to that clone. Separate loopback daemons exercise clean installation, reload and upgrade from the previous commit. The upgrade declines first, checks the previous build, applies the reviewed commit and checks settings, grants, activation against #56 and a fresh preview.
- **0.1.3 scope (2026-12-20).** The approved release combines host discovery and the [owner workflow changes](../specs/mesh/README.md#implementation-in-progress) in one Git package. Installing it does not enable automatic takeover on its own. *([ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s three physical `etcd` voters were superseded by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) on 2026-12-20.)*
- **Publication.** Only a push to `refs/heads/main` qualifies for the write job. The push filter and a separate job condition enforce that rule. The write job compares the previous distribution commit and verified Git tree with the checkout and downloaded package. It skips superseded source revisions and fast-forwards only `paseo-plugin`. A failed preflight or a changed artifact or base stops publication. The job never runs candidate code or enables remote services.
- **Public verification.** A final read-only job repeats the checks against GitHub with `bash scripts/check-paseo-release.sh ABSOLUTE_CANDIDATE PREVIOUS_COMMIT PUBLISHED_COMMIT`. A failure here means publication already happened and the live upgrade is unverified. Inspect the evidence and correct the release through the same workflow. Never force-push the distribution. This gate covers the package and sample policy, independently of UI sign-off and multi-host execution.


---

## 3. `google/agentmesh` Wire Integration

### 3.1 Local `agentmesh-node` Client (`AgentMeshClient`)

**Discovery contract ([ADR-0004](../adr/0004-cross-platform-discovery.md)).** `@agentmesh/core` owns transport selection. For a refresh to succeed, both probes must return HTTP 200, local identity must supply a peer ID, all five service catalogs must be read through their final page, and every distinct provider must have matching peer evidence. An omitted label map in a valid evidence response represents an empty map. Missing or mismatched evidence fails the whole refresh. Nodes that reject the `egress` query also fail discovery. A successful catalog can omit unreachable providers, so a missing peer cannot prove a task stopped.

Egress entries must be individual lowercase destination hostnames. Reject IP literals, wildcards, ports and URLs. Return only the service type, name, peer ID and verified labels. Discovery invokes no destination and adds no proxy, pairing action or credentials. See the [upstream capability map](agentmesh-capabilities.md) for integration limits.

**Transport setup.** The [node API](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/node-api.md) restricts identity and peer evidence to owner-only Unix sockets or verified mTLS. On macOS/Linux the default is `<data-dir>/agentmesh.sock` (mode `0600`). On Windows or explicit `transport: "tcp"`, the client connects to `127.0.0.1` (default port `8080`) over mutual TLS. Both transports check each evidence peer ID against the discovered provider.

Configure the [node listener](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/gateway_server.go#L335-L349) with `--tls-cert` (server certificate with IP SAN `127.0.0.1`), `--tls-key` (server key), `--tls-ca` (CA trusted to issue client certificates) and `--api-token-path`. The bridge keeps #2's [mesh bearer header](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/sidecar.go#L488-L523) over TLS. Plain HTTP and tokenless TCP are unsupported.

The client reads four operator-provisioned files from `dataDir` on each TCP refresh. `mesh-ca.pem` authenticates the server. `mesh-client.pem` and `mesh-client-key.pem` hold the client certificate chain and matching private key. `api-token` supplies `X-Mesh-Authentication: Bearer <api-token>`. Require current-user ownership, Unix mode `0600` for the key and token, and no group or other writes for certificates. On Windows, all four files require owner-only ACLs checked via PowerShell. Missing or rejected credentials clear readiness.

**Windows `PERMISSIONS` troubleshooting.** The local client checks credentials before contacting the node. Older builds reported one generic error. New messages identify directory or file problems, PowerShell failures, and the file and reason for a rejected ACL. Check as the account running the Paseo daemon. The **Node data directory** setting takes precedence over `AGENTMESH_DATA_DIR`, which defaults to `%APPDATA%\agentmesh` when unset. The daemon must be able to run `powershell.exe` within five seconds. Its account must own all four files and be the only identity granted access by explicit or inherited `Allow` rules. Keep file contents private and avoid broadening access. Live Windows ACL verification remains open.

`start()` refreshes immediately and every minute. Concurrent refreshes share one request sequence. Each refresh has a one-minute deadline. A full page without new services fails the refresh. Evidence reads run in bounded batches and stop on failure or disposal. Readers see the previous complete snapshot until the refresh succeeds or fails. `snapshot({ type, labels })` reads memory only, matching all requested labels and returning only matching services. Neither credentials nor raw HTTP responses are cached.

| Core snapshot | Paseo behavior in #4 |
| --- | --- |
| `ready: false`, `error: null`, no peers | `mesh.status` reports startup. Show discovery in progress. Peer queries report that discovery is pending. |
| `ready: true`, `localPeerId`, `peers` | `mesh.peers` and `mesh_discover_peers` return the same filtered data. Each peer carries `peerId`, `labels` and services with `type` and `name`. Zero matches is a successful result. |
| `ready: false`, structured error, no peers | Clear prior results. Surface the error code, safe message and HTTP status when present. Never substitute an empty success or run a mesh request locally. |

The server owns a single polling client and stops it on disposal. `agent.open.before` and `mesh.status` call `client.status()` to read cached readiness and identity without copying the peer list. Ordinary sessions can open in all three states. Only a complete successful refresh restores readiness.

**Paseo discovery (#4).** The server resolves `AGENTMESH_DATA_DIR` or the [node's default user configuration directory](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/store.go). The server maps initial startup to the wire error code `STARTING`. `mesh.status` takes an empty object and returns readiness plus the local peer ID or a safe error. `mesh.peers` and `mesh_discover_peers` accept optional `type` and `labels` and include a peer list. The tool sets `isError` when discovery is unavailable. The Mesh screen queries the daemon cache by host ID. Only the core performs network discovery.

**Setup and recovery (#6).** Doctor uses the same core checks and identifies the failing step, including credential access, certificate trust or expiry, bearer rejection, readiness and peer evidence. Show file names and remediation without exposing file contents. After an operator rotates credentials, the next refresh reads the replacement files. Keep the plugin bridge's inbound `bridge.token` separate from the node's `api-token`.

Verified `agentmesh-node` HTTP endpoints used by `@agentmesh/core`:

| Operation | Route | Auth / Notes |
| :--- | :--- | :--- |
| Liveness & readiness | `GET /healthz`, `GET /readyz` | Require HTTP 200 on both before reading identity or services |
| Local identity | `GET /mesh/identity` | Retain only `peer_id` from the evidence response |
| Peer & service discovery | `GET /mesh/service/discover?type={type}&limit={limit}&offset={offset}` | Group `peer_id` and `srv_name` rows by provider for `mcp`, `a2a`, `acp`, `inference` and `egress` |
| Attested peer labels | `GET /mesh/peer/{peer-id}/evidence` | Read `labels` from verified peer evidence |
| Call remote MCP service | `POST /mesh/{peer-id}/mcp/{name}` | Streamable HTTP JSON-RPC; mesh token in `X-Mesh-Authentication` (`Authorization` reserved for target backend) |
| Call remote A2A 1.0 service | `ANY /mesh/{peer-id}/a2a/{name}/{path}` | Fetches rewritten `/.well-known/agent-card.json` and calls A2A endpoints |
| Task-scoped Biscuit (M3) | `POST /oauth/token`, `POST /oauth/revoke` | Mints/revokes short-lived task-attenuated Biscuits for delegated runs |
| Network & multiaddr diagnostics (#85) | `GET /debug/network-info` | Throttled read-only inspection for `AgentMeshClient` / `diagnoseNode`; `analyzeNodeNetwork` strips raw IPs before returning `Diagnostic` or `nodeNetwork` state |
| Mesh & router status (#85) | `GET /debug/mesh-info` | Throttled read-only router and relay status inspection paired with `/debug/network-info` |

### 3.2 Static Service Publication (`agentmesh-node.yaml`)

Because `google/agentmesh` forbids runtime service registration by security design, each Paseo node runs a single local plugin HTTP server bound strictly to `127.0.0.1:<port>` (default `127.0.0.1:6780`) with a randomly generated per-install secret saved with mode `0600` at `<paseo-home>/plugins/agentmesh/bridge.token`.

The node's `agentmesh-node.yaml` exposes two static services pointing at that loopback bridge. [One service name can serve only one type](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/node-config.md#services). The generator uses distinct defaults `mcpServiceName: "paseo"` and `a2aServiceName: "paseo-a2a"`. Copy the generated services into the existing node config, preserving other services and policies. Set `nodeConfigPath` to the absolute path for Doctor if the config is outside the plugin process's working directory. The default is `./agentmesh-node.yaml`. Doctor compares each name, type, target and token path without echoing unrelated YAML.

```yaml
version: "v1alpha1"

labels:
  runtime: paseo
  os: linux
  arch: x86_64
  # operator-defined labels (must be allowed by control-plane PolicyRole.allowed_labels)
  # gpu: rtx4090
  # team: platform

services:
  - type: mcp
    name: paseo
    description: "Paseo coding-agent mesh bridge (workspaces, agents, callbacks, hybrid pairing)"
    target_url: "http://127.0.0.1:6780/mcp"
    target_auth_path: "/home/user/.paseo/plugins/agentmesh/bridge.token"

  - type: a2a
    name: paseo-a2a
    description: "Paseo A2A 1.0 coding-agent endpoint"
    target_url: "http://127.0.0.1:6780/a2a"
    target_auth_path: "/home/user/.paseo/plugins/agentmesh/bridge.token"
```

> **Deployment gate (#3)** — Follow the [two-machine validation runbook](../runbooks/m0.md). Before enabling remote execution, callbacks or native pairing, verify on two real nodes that `target_auth_path` injects the bearer for both protocols, including card probes. Prove the forwarding node strips attacker-supplied `X-Peer-Id` values and sets that header from the authenticated mesh identity. The bearer authenticates the local bridge client only. A forged ID behind a valid bearer could impersonate another peer. Keep the services unpublished until these guarantees hold. Missing bearer injection must fail closed even on loopback.

#### Single-host transport observations for #3

On 2026-12-15, two separate `agentmesh-node` processes built from `2cd63a2940231ab78ecb3b906af96bb149bce935` with the [peer-binding patch](#peer-bound-task-credentials) ran on macOS 26.5.1 arm64. They used independent temporary identities, upstream's mock enrollment service and router, a direct loopback peer connection, and the [M0 probe](../runbooks/m0.md) over the caller's Unix socket. This run used node-level authorization.

- All 14 backend requests carried the expected `Authorization` bearer from `target_auth_path`. Four local startup requests had no peer ID, including MCP initialization and Agent Card retrieval.
- All ten remote requests carried exactly one `X-Peer-Id` matching the caller. The second round supplied the provider ID as a conflicting header on every request. The backend still received the caller ID.
- Both routes also carried `X-Mesh-Actor-Node`, `X-Mesh-Origin`, `X-Mesh-Principal`, `X-Mesh-Roles`, `X-Forwarded-Host` and `X-Forwarded-Proto`. No dedicated OIDC subject or label header appeared. The observer retained header names only. This does not establish the meaning of principal or role values.
- Both Agent Cards advertised JSON-RPC 1.0 at the rewritten local mesh path for the provider and service. Both synthetic `GetTask` calls succeeded.

Single observations in milliseconds, including MCP initialization and echo, are shown below. These timings characterize this loopback run only.

| Request | Normal | Conflicting peer ID |
| --- | ---: | ---: |
| MCP | 41 | 74 |
| Agent Card | 21 | 17 |
| A2A GetTask | 24 | 14 |

#### Two-Mac relay validation

On 2026-12-15, two arm64 Macs (macOS 26.5.1 and 27.0.1) ran separate patched nodes at the revision above. B hosted a disposable TLS `agentmesh-one` control plane and router behind a TCP forwarder restricted to the two test hosts. Both nodes enrolled by bootstrap token. Policy bound the caller and publisher grants to the individual test peer IDs. Node APIs used owner-only Unix sockets.

The nodes shared a private LAN. A's connection log for B showed an active `/wss/p2p/<router>/p2p-circuit` connection during both the synthetic probes and the built-in Paseo test. The node sockets showed connections to the router listener. This confirms relay use. It leaves separate-NAT traversal and direct transport negotiation unverified.

All six caller checks passed. All ten remote backend requests, including MCP initialization and both Agent Card fetches, had a valid bearer and exactly one `X-Peer-Id` matching A. Sending B's ID in that header on the second round still yielded A's ID. Local readiness probes received the bearer without a remote ID. Both remote routes also carried `X-Mesh-Actor-Node`, `X-Mesh-Origin`, `X-Mesh-Principal`, `X-Mesh-Roles`, `X-Forwarded-Host` and `X-Forwarded-Proto`. No dedicated OIDC subject or label header was observed during bootstrap enrollment. Header names alone do not establish claim semantics. Both cards exposed the expected JSON-RPC 1.0 interface under A's local mesh URL.

| Request | Normal (ms) | Conflicting peer ID (ms) |
| --- | ---: | ---: |
| MCP initialization and echo | 143 | 53 |
| Agent Card | 35 | 13 |
| A2A GetTask | 17 | 16 |

Paseo 0.21.3 on B returned HTTP 404 for `POST /mcp`. The daemon log and the published `@getpaseo/server@0.21.3` bootstrap identified `/mcp/agents`. It returned HTTP 401 without a bearer. The [isolated smoke test](../runbooks/m0.md#verify-paseo-and-the-network-path-separately) used that route with the disposable daemon's own credential. The plugin's separate `/mcp` path is unchanged.

On A, `agentmesh-node mcp-stdio --auto-start=false --watch-interval=0` exposed the remote catalog. Via `call_remote_tool`, `list_workspaces` returned B's single empty test workspace (250 ms), `create_agent` started one Codex agent with a test prompt (5,209 ms to acknowledgment), and `get_agent_activity` retrieved the reply (125 ms). Each measurement includes starting a fresh stdio client and initialization. The reply was observed within 17,065 ms of submission including the delay before reading activity. The reply matched B's local assistant message and the workspace remained clean. These are individual observations. No plugin task credentials or native pairing were exercised. The test services, credentials and temporary homes were removed.

#### Two-Mac release checks for #17

On 2026-12-15, two Macs on one LAN ran the standalone npm package in isolated Paseo 0.21.3 homes, with the same pinned, peer-bound node build as #3. Both nodes were enrolled with temporary grants. The test used empty Git repositories and restricted project access. No peer addresses were manually added to the plugin.

- The caller discovered the provider's MCP and A2A services. An external `@agentmesh/core` client submitted an A2A 1.0 task to the provider and received the expected reply after observing submitted, working and completed states.
- The caller's agent used `mesh_spawn_task` to branch a remote worktree and ended its turn. A remote tool request woke the caller through `queue`. Denying it in the workspace panel returned the decision to the remote agent. Both task stores recorded completion with the expected denial marker, and a second queued message woke the caller.
- With explicit peer approval and relay enabled, **Pair Native Host** connected to the expected Paseo server ID over the E2EE relay. Unpair removed the registration. The provider had no active Tailscale address. Direct pairing remains unverified.
- Inspected the Mesh screen, workspace panel, composer pill and popover and Settings/Doctor in light and dark Paseo Web layouts at wide and compact widths. A full-length peer ID exposed clipping in the task card. After constraining the heading to its row, the panel and popover displayed the full ID. Doctor now recognizes the pinned node's development version. The packed manifest includes three English screenshots with sample data. Human desktop and mobile sign-off remains open.

#### Two-Mac team and recovery checks

On 2026-12-16, two Macs on one LAN ran the packaged plugin from `1b72aef` in isolated Paseo 0.21.3 homes with peer-bound Agent Mesh nodes. Real Codex processes used scripted loopback model responses. This exercised orchestration, permissions and Git operations without paid inference.

- **Dispatch and progress (#18, #20).** The lead could not release the pending plan. After operator approval, one remote Developer started in a separate worktree. The sample addition test initially returned −1 instead of 5. The worker's first write was denied. After permission was granted, the edit passed the test. The lead's live subscription showed Codex, the Developer role, a permission wait and two of three milestones complete.
- **Interruption and recovery (#19).** Capture was blocked during the active turn. Terminating the worker's Codex process produced a failed attempt on the lead. After the operator archived the failed agent, the source host saved a local checkpoint. The review matched its base, tree and digest. Confirmation started a new worker on that same remote Mac. Its fresh worktree contained the byte-identical uncommitted edit, the original checkout was clean and the addition test passed again. Repeating confirmation was rejected. Both hosts recorded one completed task with two attempts, the first retired.

This check required the source Mac to remain available. It did not exercise recovery on another host, automatic failover, independent QA, visual rendering or release automation. The remaining milestone was a commit. The sample edit stayed uncommitted, so task completion alone does not establish release readiness.

#### Portable recovery and team display checks

On 2026-12-16, the [Paseo recovery tests](../../test/paseo/recovery.test.mjs) exercised three peer identities with the real plugin server, simulated Agent Mesh nodes and Paseo hosts, and disposable Git repositories. The local-only checkpoint could not move to another peer. The portable case also ran across two Macs on one LAN, with the replacement on the second Mac and mutual TLS between test harnesses.

- A simulated 503 from the source during retirement blocked confirmation. No replacement started. After the source became available and confirmed retirement, one replacement restored the exact uncommitted file in a separate clone. Replaying confirmation failed. The lead counted one completed task across two attempts.
- The replacement committed the restored file. The lead could not verify ancestry until the test supplied the Git objects separately. The release preview stayed blocked until a manual criterion passed. The evidence service rejected reuse of the same revision. A dirty completed worktree remained ineligible for inspection. No external CI, publication or deployment ran.
- The packaged client ran in an isolated Paseo 0.21.3 Web session with a fixture subscription. Wide and compact layouts were checked in light and dark themes. A sample Codex, Antigravity and Pi team showed a waiting prerequisite becoming satisfied and updated milestones. Replaying the cross-Mac result exposed an incorrect original-machine label in Team. The corrected list groups tasks by current machine and the attempt history identifies each machine and agent.

#### Installed plugin and live portable recovery

On 2026-12-16, both primary Paseo 0.21.3 daemons on two arm64 Macs ran the same plugin package from `66bdebc`. Both machines used the pinned node with the peer-binding and Codex routing patches. On a temporary private mesh on one LAN, each plugin discovered the other's MCP service. In each direction the authenticated inspection returned the expected peer identity, no shared projects and a denial for an unapproved workspace. The enrolled peers reported empty label maps, so this run did not verify label-based selection.

For the write test, three isolated Paseo homes loaded those same installed packages. The lead and replacement ran on the first Mac under distinct mesh identities. The initial worker ran on the second Mac. All three used real Agent Mesh nodes, Paseo daemons and Codex 0.177.4 processes. A loopback Responses fixture scripted the tool calls without paid inference. Only disposable repositories at the same base commit were eligible.

- Dispatch before approval failed. After approval, one remote worker changed the sample addition function with a one-time permission grant. The previously failing test passed. Checkpoint capture during its active turn was blocked.
- The lead observed the interrupted Codex process as a failed attempt. After the agent was archived, the lead saved a portable checkpoint. Stopping the source node prevented recovery even with a verified copy. No replacement agent started while the source was offline.
- After reconnection, a fresh review matched the saved base, tree and digest. The original attempt retired. The replacement on the first Mac restored the byte-identical uncommitted edit into a fresh worktree and passed the addition test. The lead rejected duplicate confirmation and reported one completed task with two attempts through `mesh.events`.

The test mesh, credentials and isolated homes were removed. Both primary plugins remained enabled with empty project allowlists and no recovery grants. Without a running enrolled node, discovery reports `UNREACHABLE`. This check covers operator-confirmed recovery after reconnection. Automatic failover, live mixed-provider execution, separate NATs and native visual sign-off remain unverified.

#### Persistent two-Mac discovery

On 2026-12-16, the two primary Paseo hosts moved to a private, discovery-only mesh on the same LAN. Both use per-user LaunchAgents at login. The hub Mac must be awake and logged in. Its `agentmesh-one` listener is loopback-only. A small TCP forwarder accepts only the two configured LAN source addresses and passes TLS through to the hub. Each node trusts the hub certificate through its own `--ca-cert` file. There is no public tunnel or system trust change.

Each machine generated its own node key and used a separate single-use bootstrap token. The node role permits the enrollment labels. Only the two exact peer-ID bindings grant publication of `mcp://paseo` and access to the opposite node's catalog. Selecting `runtime=paseo` and the other host's label narrows discovery. Labels alone grant no access. Both providers initially denied MCP calls locally (see the connected and trusted update below). A2A is absent, so the plugin's A2A diagnostic is expected to flag the missing service. Existing project and pairing settings remain in place.

**Operations.** Node state lives in `~/Library/Application Support/agentmesh-paseo` on each Mac. Hub state and `lan.cjs` live in `~/Library/Application Support/agentmesh-one` on the hub Mac. Keep these directories owner-only. Inspect the jobs and node readiness as the logged-in user.

```sh
launchctl print "gui/$(id -u)/io.github.yaurora.agentmesh.node"
curl --fail --unix-socket "$HOME/Library/Application Support/agentmesh-paseo/agentmesh.sock" http://localhost/readyz
# Hub Mac only
launchctl print "gui/$(id -u)/io.github.yaurora.agentmesh.hub"
launchctl print "gui/$(id -u)/io.github.yaurora.agentmesh.lan"
```

Use Mesh → Settings → Advanced → Run checks after the router reconnects. Check the address allowlist if DHCP leases change. When the pinned certificate still covers the live hub name, the follower rewrites the stored control-plane URL and router addresses after a hub or local address change. Rotate the pinned certificate on the hub and both nodes before 2027-12-16 if that certificate no longer covers the live name. For removal, use `launchctl bootout` on the individual job targets above and move only their matching plists out of `~/Library/LaunchAgents`. Clear the three dedicated node paths in Mesh settings. Preserve private state.

**Connected and trusted (2026-12-16).** The hub policy now also grants `mcp://paseo` in `allowed_services` for both roles, and each role's `allowed_targets` still names only the opposite node. The hub seeds `--policy-file` only on first boot, so the change was posted to `POST /policies` with the admin token. The previous live policy is kept as `policy.live-before-mcp.json` beside the hub state. Each node replaced its blanket local deny with `deny if service("mcp", "paseo"), connection_peer_id($id), !($id == "<other peer ID>");`, so a call from any other peer is still refused locally even if the mesh grants it. The original node configs are kept as `agentmesh-node.yaml.discovery-only`. After restarting the hub and both nodes, the connection check succeeded in both directions, and the bilateral request and approval made both maps show the pair as trusted. Full Access and project sharing were not granted as part of trust.

After terminating just these four jobs, launchd restarted them and both peer identities persisted. One initial directory request timed out during reconnection. Both plugins subsequently selected the correct peer and excluded an incorrect label. Remote MCP initialization returned HTTP 403 both ways. Unauthenticated hub policy access returned HTTP 401. Both enrollment tokens were exhausted. This test did not cover a full reboot or operation away from the shared LAN.

**Upgrading a dedicated macOS profile.** Explicit node settings, an environment override, a saved private identity or a platform default directory take precedence. With none present, the plugin checks only `~/Library/Application Support/agentmesh-paseo`. Reuse requires an owner-only directory (`0700`), regular owner-only configuration, database and token files (`0600`), and a unique `v1alpha1` MCP entry matching the selected service, loopback bridge URL and this Paseo home’s existing token path. An unsafe or mismatched binding stops discovery with `EXTERNAL_PROFILE_UNVERIFIED` and **Run checks** reports per-check binding and recovery eligibility status without exposing local paths, addresses, or secrets. Passive inspection creates no token, node or network.

**Missing local bridge token.** The plugin owns this local bearer. The node loads it at startup, so a missing file used to block both the bridge and a stopped follower or LaunchAgent-managed hub Mac before discovery. On startup, only an exact `ENOENT` for this installation’s token path on the restricted single-MCP profile can enter recovery. Require either the stopped-follower checks below or a stopped node whose `~/Library/LaunchAgents/io.github.yaurora.agentmesh.node.plist` passes the same owner-only, `KeepAlive: true`, binary, `--data-dir`, `--config`, and `--ca-cert` verification used by Settings repair (plus an inactive socket, pinned `hub.crt`, and no address rejection). Revalidate the binding, create the local bearer exclusively (32 random bytes, 64 hex characters, `0600`), verify it and continue normal startup on the same network without taking over or launching a child for a LaunchAgent-managed node. This replaces the unconditional confirmation step in 0.1.0 and fixes the hub-Mac deadlock in 0.1.4. It confers no peer or project access. A write failure reports `BRIDGE_TOKEN_MISSING` with no peers and allows the existing `mesh.repair-node` retry with `{action: "restore-token", confirm: true}`. A binding, active-socket, or plist verification failure stays closed. No RPC accepts a path or token. Token creation alone never establishes readiness. Live two-Mac `0.1.5` upgrade verification remains pending; automated fixtures cover LaunchAgent and follower recovery plus per-check diagnostics.

When the Unix socket is unavailable, a matching final startup error in the bounded tail of `service.log` identifies an address rejection. Both explicit and automatically detected legacy profiles surface `NODE_ADDRESS_MISMATCH` without exposing addresses. Log text never supplies a connection target. Discovery resumes once the same socket passes checks. There is no automatic takeover. The plugin never edits, kills, resets, or administers the external LaunchAgent or writes credentials automatically. Disposable tests cover profile selection, redaction, and reconnection.

**Explicit Settings repair for a co-located legacy identity.** Applies only to an Apple Silicon macOS app profile (`~/Library/Application Support/agentmesh-paseo` with co-located `~/Library/Application Support/agentmesh-one` owning `agentmesh.db`, `admin-token`, and `hub.crt`) when an operator confirms one Settings repair action for `NODE_ADDRESS_MISMATCH`. All paths and URLs are server-derived, accepting no caller-supplied paths, URLs, or credential inputs. Repair verifies static `mcp://paseo` binding (MCP-only setups may omit A2A). It confirms the same pinned local `hub.crt` covers both the stored old LAN name and the LaunchAgent `.local` SAN. It also verifies the same approved peer with old and current keys in that authoritative local hub. Repair performs single-use `node`-role recovery with no reset, admin downgrade, kill, auto publication, or changes to external settings, LaunchAgents, policy, or trust grants. It then checks final readiness and unchanged Peer ID once `launchd` brings the node back. Focused stock `v0.4.0` disposable TLS loopback tests verified LAN URL and offline expired-key drift recovery with no reset, the same peer and router after unassisted restart, and wrong-authority refusal. SDK fixture tests verified diagnostics, Settings consent, and rejection of credential and path inputs. Live legacy LaunchAgent, `.local`/LAN, and named Mac proofs remain unverified.

**Automatic restart of an unmanaged legacy follower.** Separate from passive reuse and manual co-located Settings repair, pure follower restoration applies only on `darwin arm64` when unchanged defaults auto-detect `~/Library/Application Support/agentmesh-paseo` (never explicit inputs or env overrides) outside the `NODE_ADDRESS_MISMATCH` flow. The local machine must be a follower with no local hub, `0700` directory, `0600` `agent.db` and `bridge.token`, existing pinned `hub.crt`, `v1alpha1` YAML (labels, one verified static `mcp://paseo` binding, attenuation), absent or confirmed `ECONNREFUSED` socket (not generic API failure), and both the LaunchAgent plist absent and `/bin/launchctl print gui/<uid>/io.github.yaurora.agentmesh.node` confirming a missing job (not command failure). Eligibility is rechecked after acquiring the trusted pinned managed `v0.4.0` binary.

`startLegacyNode({dataDir,nodePath,signal,config})` starts only that pinned binary (`nodePath`) using config including `tokenPath`, resolves only after confirming the original enrolled Peer ID and router attachment, cancels and guards generations on configuration change or dispose, and stops only the child it created. `refreshLegacyControlPlane` prefers a reachable DNS name from the pinned `hub.crt`, and when the stored hub URL is unreachable it probes the remaining certificate names, requires the same router peer ID from `/info`, and rewrites only `control_plane_url` and `router_addresses` through stock `state import`. Each DNS lookup runs in a worker with a two-second deadline. Probe all distinct answers concurrently under a second two-second deadline and cancel remaining probes on success or shutdown. Keep the original host for TLS and HTTP, pin the exact certificate, and read at most 1 MiB of stock `ControlPlaneInfoResponse`. Only field 4 (`router_addresses`) with the exact `/p2p/<router>` suffix counts. A banned ID or substring cannot establish a route. Use dual-stack `/dns/` routes for resolved names so an IPv6 answer remains usable. Upgrade a matching single `/dns4/` route even when the verified URL is unchanged, keeping its router port. Preserve all other exported fields, including `expire_time` and per-key metadata. Abort on an unverified import. Never reset identity, re-enroll, repair credentials or change grants, bridge tokens, peer pins or daemon jobs. Stock renewal remains independent.

Monitor the local `/debug/mesh-info` peer ID and sole attached router every two seconds. Two consecutive missed checks restart the owned child. An interface change or failed hub probe alone leaves a healthy attachment intact. On failed child startup, a fresh pinned advertisement of the expected router yields `UNREADY` → `LEGACY_NODE_NOT_READY`. An unconfirmed route yields `UNREACHABLE` → `LEGACY_HUB_UNAVAILABLE`. Both use automatic backoff. Run checks can expedite a pending retry. An unverified identity or binding still stops with `FORBIDDEN`. Local HTTPS fixtures and the Paseo host harness cover route selection and diagnostics. They do not establish physical two-Mac recovery.

A controlled stock `v0.4.0` fixture verified same Peer ID recovery after a stale socket, a stale stored hub URL, and a hub move while the follower was already running. Real Mac pair recovery and extended soak behavior remain unverified.

### 3.3 Read-only MCP inspection (#5)

The plugin serves [stateless Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) at `POST /mcp` on IPv4 loopback. The bridge creates a persistent 32-byte random secret encoded as hex at `$PASEO_HOME/plugins/agentmesh/bridge.token` (default home `~/.paseo`). The [node reads the raw file](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/backend_target.go) and supplies `Authorization: Bearer <token>`. The bridge checks the token before dispatch, including probes. Missing or incorrect credentials return 401. Unsafe files prevent binding. Windows requires an owner-only ACL. Logs use fixed diagnostics and omit SDK payloads and credentials.

Host settings `mesh` v2 default to `nodeTransport: "auto"` (platform default), `nodeDataDir: null` (use the node directory from §3.1), `nodePort: 8080` (TCP), `bridgePort: 6780`, `paseoPort: null` (resolve the local listener using the CLI) and `allowedProjectIds: []`. Since [ADR-0006](../adr/0006-consent-based-machine-connections.md), `allowedProjectIds` no longer admits remote callers. It names projects for local lead functions, and remote access comes from per-machine shares. Supply an absolute path to override the node directory. Settings changes retire the previous listener and refresh discovery. Invalid settings close the listener and surface `INVALID_SETTINGS`. Changing the bridge port also requires updating the node's static target.

The Agent Mesh settings screen saves non-secret host settings with revision checks. Use absolute paths for `nodePath` and `paseoPath` overrides. Inbound tasks default to provider `codex`, `defaultModel: null` and `toolPolicy: { preapproved: [], unmatched: "ask" }`. Operators may list exact tool or MCP server/tool pairs for preapproval and select `deny` for unmatched requests. Raw mesh MCP injection and pairing default off. The v2 migration drops the v1 `enableGatewayWrap` toggle ([ADR-0010](../adr/0010-machine-native-providers.md)).

The server supports initialization, notifications, ping and tool listing without opening a Paseo client. Inspection requires a ready discovery snapshot. Host or node unavailability returns 503. The plugin always connects its owned client to `127.0.0.1`, even when the CLI reports a wildcard listener. The first callback supplies the shared host API for subsequent calls. Cleanup closes only the owned client.

- `mesh_node_info({})` returns the peer ID, adapter runtime and version, available provider and profile IDs, pairing support and allowed projects. Discover verified labels through peer evidence.
- `mesh_list_projects({})` returns allowed project IDs and names.
- `mesh_list_workspaces({ projectId })` requires one allowed ID. Results include workspace ID, project ID, name and optional branch. The bridge filters host results independently and omits paths, remotes and raw config.

Path arguments and out-of-scope projects return 403. Read-only inspection can omit `X-Peer-Id`. Malformed values are rejected. MCP task operations, callbacks, pairing and A2A task requests require the trusted peer ID from §3.2 and reject a missing ID with 403. Project access remains limited by the host allowlist.

---

## 4. Core Interface Contracts (`@agentmesh/core`)

### 4.1 `HostRuntimeAdapter`

The following interface is the target capability model. The current implementation separates discovery and inspection in [`HostRuntimeAdapter`](../../packages/mesh-core/src/adapter/host-runtime.ts) from execution in [`TaskHost`](../../packages/mesh-core/src/tasks/coordinator.ts). The bridge authorizes the caller using fresh peer evidence and calls the optional `HostRuntimeAdapter.createNativePairingOffer({ peerId, roles })`. Hosts without this method cannot grant native pairing.

```ts
export interface HostProject {
  projectId: string;
  name: string;
  rootPath: string;
  remoteOrigin?: string;
}

export interface HostWorkspace {
  workspaceId: string;
  projectId?: string;
  name: string;
  cwd: string;
  branch?: string;
}

export interface SpawnAgentRequest {
  workspaceId?: string;
  createWorktree?: {
    projectId: string;
    action: "branch-off" | "checkout";
    branchName?: string;
    refName?: string;           // base ref for branch-off, or target branch for checkout
    baseBranch?: string;
    checkoutSource?: {
      kind: "change_request";
      forge: string;
      number: number;
    };
  };
  title: string;
  provider?: string;          // falls back to host's configured inbound default profile (provider/model)
  prompt: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface AgentStatusSnapshot {
  agentId: string;
  workspaceId?: string;
  state: "running" | "idle" | "waiting_permission" | "completed" | "failed" | "closed";
  summary?: string;
  pendingPermission?: {
    permissionId: string;
    kind: "tool" | "plan" | "question" | "mode" | "other";
    toolName: string;
    title?: string;
    description?: string;
  };
  git?: {
    branch?: string;
    headSha?: string;
    dirty?: boolean;
  };
}

export interface NativePairingOffer {
  transport: "tailscale" | "paseo-relay" | "ssh";
  connection: string;         // e.g. ws://100.x.y.z:6767 or https://app.paseo.sh/#offer=...
  serverId: string;
  label: string;
  expiresAt?: string;
}

export interface HostRuntimeAdapter {
  readonly runtimeName: "paseo" | "orca" | string;
  getNodeCapabilities(): Promise<{
    runtime: string;
    version: string;
    providers: string[];
    profiles: Array<{ id: string; notes?: string }>;
    allowlistedProjects: HostProject[];
    supportsNativePairing: boolean;
  }>;

  listProjects(): Promise<HostProject[]>;
  listWorkspaces(filter?: { projectId?: string }): Promise<HostWorkspace[]>;
  createWorkspace(req: NonNullable<SpawnAgentRequest["createWorktree"]>): Promise<HostWorkspace>;

  spawnAgent(req: SpawnAgentRequest): Promise<{ agentId: string; workspaceId: string }>;
  sendPrompt(agentId: string, prompt: string, behavior?: "queue" | "steer" | "interrupt"): Promise<void>;
  getAgentStatus(agentId: string): Promise<AgentStatusSnapshot>;
  getAgentActivity(agentId: string, limit?: number): Promise<{ entries: unknown[]; finalOutput?: string }>;
  cancelAgent(agentId: string, options?: { archive?: boolean }): Promise<void>;
  respondPermission(agentId: string, permissionId: string, decision: "allow" | "deny", reason?: string): Promise<void>;

  /** Wake a local calling agent without interrupting an active turn. */
  deliverWakeup(callerAgentId: string, message: string): Promise<void>;

  /** Subscribe to host lifecycle transitions for correlation and callbacks. */
  onLifecycleEvent(handler: (event: HostLifecycleEvent) => void): () => void;

  /** Optional: generate or register native host pairing links (Paseo hybrid mode). */
  createNativePairingOffer?(caller: InboundCallerContext): Promise<NativePairingOffer>;
  registerNativeHost?(peerId: string, offer: NativePairingOffer): Promise<{ registrationId: string; serverId: string }>;
}
```

### 4.2 Durable Task Correlation (`MeshTaskRecord`)

**Team identity.** The [live agent team graph](../specs/live-agent-team-graph.md) groups individual dispatches into attempts under one logical task. The [recovery specification](../specs/interrupted-task-recovery.md) keeps that identity stable when ownership changes. Reconnecting to an existing attempt stays automatic. Starting a replacement requires verified retirement or isolation, a validated checkpoint and operator confirmation. The local implementation persists lead-owned plans in `runs.json` and assignments on the attempt records in `tasks.json`. Existing ungrouped tasks remain valid.

Both caller and callee persist task correlations in `$PASEO_HOME/plugins/agentmesh/tasks.json`. [MeshTaskStore](../../packages/mesh-core/src/tasks/store.ts) serializes writes from a single plugin process, writes a full JSON array to an exclusive sibling file (Unix mode `0600`), renames it atomically and only then notifies subscribers. A missing file starts empty. A malformed store prevents startup. The store uses Node filesystem APIs without a native database dependency. Reconciliation uses persisted peer, task and sequence identifiers after a restart.

The following sketch summarizes the record. The linked store defines the exact schema. MCP callbacks check the callee peer and sequence number before queuing wakeups. Reconciliation polls existing tasks to recover missed updates.

**Paseo operator controls.** The Mesh screen subscribes to team events independently of the discovery query. Overview links to a specific run and task. In the target UI, a friendly name is a display label keyed by peer ID. Renaming a machine does not change its system name, identity, permissions or task routing. Machines displays the peer ID alongside any friendly label and groups native pairing by machine. The connection guide runs diagnostics against saved settings. Enrollment remains an administrator operation. The host settings editor reads projects, providers and models through the selected Paseo client. The `mesh.verified-roles` RPC reads evidence for a discovered peer. Suggestions grant no authority. The bridge rechecks caller evidence on pairing requests.

**Manual runs from Teams.** The operator chooses an existing local lead and one or more named assignments. The editor keeps stable local keys for delegation and prerequisites, prevents deletion of linked assignments and resolves keys to positional task IDs at submission. The team view derives its delegation tree, machine groups and prerequisite stages from the same run snapshot. The `mesh.worker` RPC restricts inspection to an advertised MCP service and checks the returned peer identity. The `mesh.create-run` handler refreshes the lead and checks shared projects and permitted providers before persisting the plan in that lead’s workspace. Saving starts no work. The separate `mesh.start-assignment` action accepts a run ID, revision, task ID and instructions. It resolves the current member and project from the saved run, checks the lead workspace and service, and uses the coordinator’s manual worktree dispatch for a ready first attempt. Scheduled releases and recovery retain their own approval flows.

**Live graph (#18).** The assigning agent calls `mesh_plan_run` and reads its runs with `mesh_run_status`. A manual MCP dispatch binds a run, task and revision. `mesh_bind_a2a` links an existing owned A2A handle to a matching service assignment. The `mesh.events` subscription supplies the host operator with a full task and run snapshot per revision. Subscribers ignore repeated or older revisions on the same stream. A new daemon stream starts with a fresh snapshot. The client separates delegation, prerequisites and machine placement, counts leaf tasks and preserves the last confirmed progress on disconnect. A requested provider remains distinct from the runtime reported by the worker. `mesh_report_progress` carries a phase and explicit milestones. A worker can relay one child's status to a named lead with the child's consent. This grants no control over that child.

**Checkpoint recovery (#19).** Recovery is disabled until the assigning and receiving hosts configure matching peer, project and repository grants. The receiver also checks its project allowlist. `mesh_checkpoint` captures an idle or closed MCP worker's Git base, tree and bounded text changes (64 entries, 32 KiB). Only metadata enters the task record. A separate private digest-addressed file holds content. Local mode retains it on the worker. Portable mode permits a verified copy on the assigning host and transfer to an authorized mapped destination. Changing the repository mapping invalidates the saved checkpoint for that mapping.

The operator reviews a failed attempt and exact destination through `mesh.recovery`, reconciles external effects and confirms within five minutes. The coordinator checks destination support, obtains a closed-worker retirement receipt, records the replacement and asks the destination to verify the tree in a fresh worktree before starting an agent. A host can supply independent isolation evidence for a disconnected source. Stock Paseo lacks this capability and waits for the source. A disconnect alone never authorizes a replacement. Restore supplies the verified files, task criteria and bounded brief. It excludes conversation state and never replays external actions.

```ts
export interface MeshTaskRecord {
  meshTaskId: string;               // caller UUID or peer/message-derived ID for inbound A2A
  direction: "outbound" | "inbound";
  protocol: "mcp" | "a2a";
  projectId: string;
  callerPeerId: string;
  callerServiceName?: string;       // e.g. "paseo" for push callback routing
  callerAgentId?: string;           // local agent to wake via deliverWakeup()
  calleePeerId: string;
  calleeServiceName: string;        // e.g. "paseo" or "o11y"
  remoteTaskId?: string;            // A2A taskId or callee meshTaskId
  localAgentId?: string;            // on callee: spawned Paseo/Orca agentId
  localWorkspaceId?: string;
  state: "submitted" | "working" | "input_required" | "completed" | "failed" | "canceled";
  lastSeq: number;                  // monotonic sequence for idempotent callbacks
  lastSummary?: string;
  pendingPermission?: PendingPermission;
  git?: GitStatus;                  // branch, head SHA and dirty state
  createdAt: string;
  updatedAt: string;
}
```

### 4.3 Distributed software delivery

[ADR-0013](../adr/0013-mesh-product-boundary.md) limits this workflow to distributed execution, recovery and evidence for caller-supplied work.

**Cross-session coordination target.** The [shared work registry](../specs/cross-session-coordination.md) extends admission across independent runs and participating standalone sessions. The core compares approved repository identities, path scopes and shared resources. Competing requests must reach one authoritative decision per protected scope before dispatch. The receiving adapter checks current ownership and local authorization. Uncertain ownership blocks transfers until reconciled under [the continuity rules](#44-continuity-across-machines). Existing planning checks operate within a run, and per-daemon capacity accounting cannot serialize writers across hosts. Unmanaged changes remain observable only where authorized.

**Participating deployments (#41).** In Settings, designate the same peer as reservation authority on the lead, worker and authority. Map each permitted worker peer and project ID to a common repository ID. The authority must serve MCP as `paseo`. Grant the worker access to the authority's reservation tools and the lead access to the worker separately. Mapping a clone grants no project, pairing or deployment access. Keep a single plugin writer for the authority's data directory. Drain claims and reconcile outstanding outputs before reconfiguring ownership. The plugin has no coordinator succession protocol.

- Managed MCP work requires an isolated branch-off worktree at a full commit ID. Use repository-relative write paths and stable shared names such as `contract:auth`, `migration:orders`, `environment:qa` and `deployment:staging`. An empty path list reserves the repository. Agree resource names across deployments. Exact shared names serialize writers even across repositories.
- The lead checks the worker mapping. The worker uses authenticated `mesh_reserve_work` before workspace creation, rechecks the claim for spawn and follow-ups, and verifies the actual base and local capacity. The authority commits all paths and resources together in `coordination.json` by atomic rename. Conflicting claims grant nothing. Only the mapped worker may send `mesh_report_work`. Lost contact preserves ownership.
- The authority operator reviews versioned decisions in Teams. Queue, divide and consolidate are proposals. Submit a new reviewed plan for changed work. For a queue, attach the proposal and each predecessor's accepted output IDs as `workReceipts` on the revised assignment. A split may cite the approved proposal and must pass the ordinary conflict checks. Consolidation leaves work with the existing owner. Only previously released outputs can be prerequisites, so forward and cyclic dependencies cannot grant execution. The authority records its peer identity with the decision. After verified stop, reconcile outstanding effects and record the accepted commit before admitting an overlapping successor. Cross-repository consumers of a shared resource must cite the latest release receipt for that resource. Checkpoint replacement instead binds the old worker's stop receipt to one digest, destination and new attempt through `mesh_replace_work`. A stale version cannot release ownership.
- Git observation uses the authorized worktree only. Detected drift holds further admissions across that repository until reconciliation, blocks follow-ups and prevents successful completion. Checkpoint export is subject to scope validation. Integration independently checks declared paths and rereads approved inputs before returning a candidate. See [coverage and limits](../specs/cross-session-coordination.md#implementation-status).

**Local implementation and limits.** Local tests exercise the core with host-supplied evidence. The Paseo adapter supports the following operations.

- **Planning (#20).** `mesh_recommend_workers` returns advisory matches. A scheduled plan binds the source digest, requirements, criteria, base commits, providers, dependencies and concurrency limit. `mesh.plan-action` separates one-hour approval of a particular revision, release of eligible first attempts and pause. Each release checks completed prerequisite Git results and starts isolated worktrees at the declared bases. The receiver accepts its configured provider and reserves one scheduled slot by default. It persists the requested provider with the worktree and records the launch claim before calling the host. An unresolved claim blocks another launch across restarts. Declared paths and contracts detect planning conflicts. File enforcement, verified spend limits and combining predecessor changes require additional host support.
- **Evidence (#21).** A local operator can inspect a completed candidate with one clean head per allowed project. The daemon checks Git ancestry and binds manual verdicts to the candidate and evidence revision. A manual inspection covers at most 256 criteria. After host settings reload, reopen Evidence to revalidate the candidate. A failed store load blocks evidence-dependent views until inspection succeeds. Divergent heads block inspection. Independent review, matrix execution and repair claims have core contracts. Paseo supplies no external CI runner.
- **Integration.** Combine approved task outputs in isolation, preserving order, scoped writes and revision identity. Revalidate the inputs before releasing dependent work. Return the combined commit for verification. Mesh does not publish it.

Use the existing single-writer atomic persistence model for versioned records and durable claims. Commit state before notifying subscribers or initiating a side effect. Deduplicate by the owning identity and operation key. On restart, reconcile pending claims before scheduling. Preserve existing ungrouped tasks. Never fabricate missing history. Expose authorized snapshots and revisioned updates through the team views. A stale client may inspect permitted history but cannot approve a changed plan or candidate.

The core owns validation, coordination, integrity and decisions. Host capabilities supply facts and execute approved operations. Use existing authenticated mesh operations with explicit capability negotiation and owner-checked Paseo actions. An unavailable capability blocks its dependent operation. Native pairing remains optional. Secrets stay at the enforcement point. No new transport, node administration API or standing external write grant is required.

### 4.4 Continuity across machines

**[Team state](../specs/distributed-team-state.md) (target only).** [ADR-0007](../adr/0007-distributed-team-state.md) adopts multi-writer replication for team-state records: evidence and assignment proposals in the first increment. Writing them requires no coordinator. Execution grants, reservations, plan approval and run decisions stay serialized at their authority under [ADR-0005](../adr/0005-exclusive-coordinator-succession.md) and the [#41 contract](#43-distributed-software-delivery); a proposal becomes work only through a grant. Each change is author-signed and verified at every replica. Direct synchronization is limited to [mesh machines](../adr/0009-app-introduced-machines.md). Single-writer persistence below describes local storage. The current run harness does not implement team-state replication.

**UI authority.** The Paseo client must conform to [Pulse Mesh](../design/README.md). Apply the [design acceptance gate](../specs/acceptance.md#pulse-mesh) to every UI change. The local plugin routes legacy Cockpit links through Overview and retains the workspace panel ID `mesh-tasks` for the Explorer-only Mesh tasks contribution. The global screen has four destinations. Overview owns projects and decisions, Teams owns organization and live assignments, Machines owns connections and skills, and Settings owns notifications, advanced infrastructure and version information. Preserve deep links by resolving authorized identities rather than comparing labels. Route each decision once, including when a user opens an older notification.

**Project access and unattended execution (target).** Manage each Git binding and its read and run grants once in Project overview. The machine inspector projects those links read-only. Linking, cloning or initializing a local repository creates no grant. A worker must independently allow the project and execution, even when the owner has selected it. An optional team preference can narrow placement. Apply [ADR-0010](../adr/0010-machine-native-providers.md) to every executor. A denied operation blocks the affected task without prompting or escalating. No SDLC state is created.

**Workspace handoff.** Overview resolves the approved project through `mesh.workspace`. The Explorer panel filters live tasks by workspace and project and excludes runs spanning other projects. Missing bindings show an unavailable state. No repository scan, milestone draft, engineering memory, release or incident service is registered.

**Upgrade behavior.** Only stored runs accept the former Delivery marker. The server projects historical team identity into the live snapshot. Approval, release and recovery of those plans fail closed. Workers reject retired draft requests before opening a workspace. The read-only pending-effects check validates legacy `releases.json` on startup. Missing journals have no entries, malformed journals fail loading and unconfirmed effects hold dependent work. No old records are deleted or replayed.

Personal names and reusable member templates use device settings. The replicated team contains a copy of the chosen profile, its reporting line and placement rules. A display name never replaces a verified peer ID. A disconnected or removed machine cannot dispatch work under its old assignments. An approved project subset can narrow the host's project grants. A skill assignment grants no tools. The live view validates the attempt, revision, worker, peer and lead before showing recent activity. The Live graph shows the last confirmed follow-up to the worker and delivered summary to the lead within 15 minutes. The coordinator keeps direct exchange timestamps, direction and participant IDs in memory for the current session. When a child explicitly shares progress with the upstream owner, the immediate caller may include the most recent observed delivery time in each direction in that scoped report. This metadata can persist with the report. It conveys neither transcript text nor access to the child. Relayed exchanges are labeled and expire from the UI after 15 minutes. The graph requests metadata without transcript text and rechecks access before returning an exchange. Reporting lines, progress relays and timeline entries alone never create arrows. The worker chat link requires a verified machine with a Paseo server ID. Direct conversations outside these observed deliveries are unavailable. The Teams landing page shows the roster. Inspecting an assignment from Live replaces the chart with that run, and returning restores the same team and attempt if still current. Historical assignments keep their roster and lead identities. The Live graph groups the selected team's sessions by roster ID, retaining idle members. Runs without persistent team metadata remain accessible through Overview and stay out of named teams. The project access implementation removes the per-machine grant editor and the global executor picker.

**Project binding and admission.** The owner chooses a Paseo project directory or enters an absolute host path. The host checks the real Git root, opens it through the installed Paseo workspace API and checks the returned project identity against the local project list. New directories are created exclusively. Clone accepts credential-free HTTPS URLs and runs without terminal prompts or submodules. A failed Git operation or failed settings revision check leaves the local folder for inspection and confers no authority. A retry can link an existing root. Existing authenticated clones can be linked locally.

The revisioned host settings keep project IDs, new binding markers and optional team associations. A team association grants nothing and leaves pinned runs unchanged. When a manual assignment selects a team member, the host checks the associated team revision, pinned machine and allowed provider against the worker. The run pins the team identity and revision, member ID and requested executor. The manual assignment path rejects imported model, effort or mode overrides it cannot verify. Custom roles remain independent of team membership. The machine store persists local policy and peer-specific read and execution lists. New bindings start with no local execution. A pre-existing Anchor allowlist retains its earlier local scope. Saving project access compares the displayed grant before replacing just that project. For manually connected peers the receiver gate is persisted before updating a matching legacy share. A failed legacy share update cannot authorize the new share through that path. The owner must refresh and check both peers.

For caller-scoped inspection, `mesh_node_info.executionProjects` is restricted to visible projects the receiver will execute for that caller. The sender filters candidates and checks dispatch. The worker independently gates launch on project scope, policy and machine-native mode discovery. An interactive-only or unknown mode cannot qualify by being the provider default. The worker denies unexpected tool prompts. For an outbound A2A tool prompt, Paseo sends a denial and marks the task failed. An unconfirmed denial is identified in the task summary. A worker rejection exposes a bounded reason rather than raw provider output. Class B approvals are unchanged.

**Version compatibility.** Earlier records without `rosterId`, `leadMemberId` or relayed `exchanges` remain readable. Older strict validators reject reports or stored records containing these new fields. Upgrade participating hosts together before using nested activity reporting. A downgrade cannot assume newer task data is readable.

**Presentation target.** The [approved interaction design](../specs/mesh-team-redesign.md#approved-interaction-design) uses the same run and task identities for the wide inspector and compact hierarchy. Resolve conversations, diffs, artifacts and routing measurements against the authorized attempt and relevant revision. Keep unavailable data explicit. A discovery result alone cannot authorize inspection or dispatch.

**Current boundary.** The assigning host serializes dispatch and recovery for its scope, including each nested assignment. Local persistence supports reopening that host. A portable task checkpoint on the assigning host can protect against losing the worker, but does not protect against losing the only copy of the run. Stock Paseo lacks independent worker isolation evidence. The [live recovery check](#installed-plugin-and-live-portable-recovery) required the original worker host to reconnect.

**Target boundary.** For the [redesign](../specs/mesh-team-redesign.md), separate three responsibilities even when one machine performs all of them.

| Responsibility | Durable information needed elsewhere | Condition to resume |
| --- | --- | --- |
| Lead agent | Approved goal and revision, decisions, open questions, artifact references and current assignments | Authorize a new lead and reconstruct the brief. Keep existing attempts. |
| Worker | Verified checkpoint and bounded handoff for the exact task and attempt | Prove retirement or independent isolation, reconcile effects, confirm the destination and grant new credentials. |
| Coordinator | Authorized scope, run revision, assignments, active claims, reservations, pending operations, receipts and deduplication history | Establish exclusive succession, reconcile with the receiving hosts and invalidate the old owner's authority before accepting new decisions. |

A protected run needs independently verified state outside the machine whose failure it claims to tolerate. Before initiating a protected operation, make its intent and correlation key recoverable outside the coordinator. Record confirmed outcomes separately. A surviving host must distinguish an operation never sent from an operation whose outcome is unknown. If it cannot, reconcile before retrying. Never infer exclusivity from a copied file, a timeout, a new lead or possession of an old credential.

The core evaluates admission, plan revisions, checkpoint integrity, current ownership and idempotency. Host adapters provide independently verifiable evidence and enforce local controls. A destination must reject superseded decisions even after a restart or partition. Revocation and residency apply to replicas, handoffs and views. A host with only a historical copy has no execution rights. Native pairing stays optional under [ADR-0003](../adr/0003-hybrid-paseo-host-pairing-over-tailscale-and-relay.md). Discovery stays subject to [ADR-0004](../adr/0004-cross-platform-discovery.md).

**Coordinator authority (#29).** [ADR-0005](../adr/0005-exclusive-coordinator-succession.md) specifies a single independent authority, acknowledged run records and a fresh receiver check for each decision. An isolated receiver waits for the coordinator. The core harness demonstrates the decision boundary. The plugin keeps single-host coordination. No live transfer endpoint is enabled.

#### First redesign increment

**Machine eligibility (#25).** Machines compares an advertised MCP service, permitted project, provider, required tools, verified labels and available managed capacity. Inspection uses the authenticated caller to return applicable handoff rules only for visible projects. Both hosts must approve the repository mapping and portable transfer. A matching label or native pairing cannot supply missing permissions or tool evidence. Stock Paseo exposes provider and managed slot information but no validated toolchain inventory. The server checks fresh worker data on plan creation. The receiving host still owns final admission.

**Live graph (#26).** The current logical task links all attempts. Overview, workspace entry and notification routing use the run and assignment identities. Notification links additionally check the attempt. The inspector shows the actual provider, current host, affected dependents, next decision and copy coverage. A stale subscription retains a limited hierarchy and disables actions. Revocation removes protected details. A worker can be unreachable while the assigning host still has an inspectable copy.

**Portable brief (#27).** An approved milestone, a requested handoff or an operator capture queues work until a consistent safe point. `mesh_report_progress` accepts explicit bounded notes in `brief` and a `handoff` request. Ordinary status and callbacks exclude the notes. The versioned checkpoint binds the approved goal, task, criteria, run, attempt, source, project, repository, milestones, timestamp, decisions, checks, effects, omissions and next action to the Git base, tree and bounded edits. Treat all narrative as untrusted data. Keep the previous verified copy during active edits and failed publication. At retirement the source revalidates the reviewed digest against the saved attempt, even if a newer capture lost its reply. The graph distinguishes a busy worker, denied access and an unavailable checkpoint.

The worker records a local copy. Portable storage requires matching recovery grants at the source and assigning host. The assigning host validates the contents and identity, flushes the file, renames it atomically, reads it back and records an acknowledgement. Only then can the graph show off-machine coverage. Verify that the configured peers occupy independent machines before relying on that protection. Two peer IDs can share a physical host. Inspection rechecks the grant and integrity. Neither acknowledgement nor inspection transfers authority.

**Worker isolation (#28).** At confirmation the coordinator first looks up the persisted remote task and execution ID. A live attempt stays attached and missed results are reconciled. An authenticated retirement response must match the execution, source peer, attempt, checkpoint digest and fresh replacement challenge. A disconnected source requires a verified portable copy and a trusted, independently administered `TaskHost.verifyIsolation` adapter. The adapter must prevent further writes and resumption across restarts, including through any remaining storage or service paths, and reconcile ownership before readmission. It must verify that enforcement externally before returning the exact peer, project, execution, attempt, run, task, assignment revision and fresh challenge with `enforcement` set to `writes-and-resume-disabled`. Unavailable or conflicting proof yields **Waiting for stop confirmation**. User assertions and ordinary mesh revocation are insufficient. The harness models this external gate. Stock Paseo supplies no such verifier. Protected #41 transfers still require the original worker's authenticated reservation receipt.

For recovery outside #41, permit the destination to call `mesh_consume_restore` on the assigning peer's configured Paseo MCP service. After recording retirement and the replacement, the coordinator allows one authenticated redemption during dispatch, bound to the prior and new attempts, destination peer, project, provider and digest. The destination checks the title and criteria against the verified brief before redemption or reservation. A missing reverse route, expired dispatch, restart or replay blocks launch. Reconcile an uncertain dispatch before retrying.

#### Planning through verified results

**Proposals and admission (#30, #34, #36, existing implementation).** Overview and the `mesh_propose_run` conversation tool support editable, deterministic suggestions from goal clauses and platform constraints. The operator reviews role names, checks, write scopes, dependencies, placement evidence and transfer expectations. An authenticated `mesh_node_info` request with `includeBases` reads Git heads only for allowlisted projects. Ordinary discovery runs no Git commands. Preview and discard perform no dispatch. The original manual roster remains available. Saving creates a pending plan under the reviewed ID. In Teams the operator can edit an agent's pending proposal before approval. A stale save is rejected and the plan must be reopened. Plan approval covers first attempts for one hour, under the reviewed parallelism limit. The plugin binds approval to the authenticated Paseo API context. The SDK exposes no verified individual human identifier. A different context or daemon restart requires fresh approval. Host admission, tool permissions, replacement and release remain independent.

Fresh discovery and receiver admission gate each start. A plan can move a still-unclaimed task only after reviewing and rechecking its alternative. A submitted claim waits for reconciliation. Pause blocks new work. Cancellation requests stop active workers and leave uncertain responses visible. A consumer waits for accepted prerequisite outputs. For different accepted heads in one project, Teams shows the exact inputs for the dependent task or final review. The operator can use `mesh.combine` to produce a local commit from these inputs. The core checks the common base, declared file or directory scopes, ancestry and conflicts against the approved project. It records the resulting head against the reviewed attempts and input digests. This moves no refs and transfers no Git objects. The authorized project must already contain the input objects, and the receiving project needs the resulting commit. An authenticated `mesh_node_info` probe with `projectId` and `baseCommit` verifies the exact local commit even when it differs from HEAD. An absent required commit blocks that placement. An operator inspection records the current attempt, criteria, Git head and dependency closure. A changed input invalidates dependent inspections while independent component checks remain current. Recheck the combined candidate separately.

**Worker and lead continuity (#31, #32).** The assigned operator inspects discovered destinations with matching project grants, the exact checkpoint base commit, available provider slots and required platform. Denied or unreachable peers produce a sanitized warning alongside any verified matches. The receiver checks the base before retirement and reserves capacity for every restore, including runs without cross-session coordination. A lost launch receipt keeps its reservation until reconciliation. Review and confirmation bind the selected attempt, checkpoint, run revision, lead, destination and Paseo context. The receiver verifies the tree before starting a new agent. Reconciliation follows the persisted replacement ID if the launch response is lost. Retired attempts retain late output as history only. A failed local lead can be replaced by an authorized idle session in the same workspace. The role change increments the plan revision, preserves historical callers and worker IDs, invalidates old lead controls and pauses approved dispatch. A replacement receives a bounded summary with no inherited approvals. Lead replacement never transfers the coordinator.

**Survivor evidence (#33, #35, #37).** The [protected run harness](../../packages/mesh-core/src/tasks/replica.ts) persists a complete run outside the original owner under explicit residency, expiry and reader grants. It records intent before the authorized receiver acts, then records the receipt. A missing receipt requires independent reconciliation. [ADR-0005](../adr/0005-exclusive-coordinator-succession.md) governs exclusive transfer and restart. The [combined loss test](../../packages/mesh-core/test/combined-loss.test.ts) removes a disposable source checkout, reconciles a surviving worker, replaces the lead, waits for independent worker isolation and verifies the restored tree. It checks late commands, one completion and refusal with only a checkpoint. Stock Paseo provides no independent authority, replica broker or isolation enforcer. The Teams status is read-only. No live succession is enabled.

**Effects and results (#38, #39).** The existing delivery journal identifies unknown outcomes by original operation ID, approving operator and project. The affected project and its consumers must wait for a matching receipt before dispatch, positive permission replies, prompts or recovery. A trusted release host reconciles using broker lookup. The stock plugin can inspect its journal and has no broker for real writes. Team result inspection and Overview use `mesh.run-result` to recheck current access, accepted Git ancestry, the combined evidence digest, producing attempts and each criterion. An unresolved effect, unfinished cancellation, missing commit or failed check blocks verification. Only independently available measurements can supply cost. Stock Paseo reports unknown. Current plugin checks are manual. Artifact references require authorized evidence. Verification grants no release rights.

#### Reviewing a run in Paseo

**Teams design target.** The [org chart and library](../specs/agent-teams.md#teams-and-members) describe team configuration. The live graph shows observed work and communication. A reporting relationship alone provides no evidence that two members exchanged messages. Profile settings do not grant access to tools or project memory.

In the selected run inspector, Teams keeps Plan, Live and Result together. Live separates completed tasks from verified deliverables. A leaf counts as verified only when its current attempt has passing checks against the combined candidate. The selected worker survives perspective and layout changes. A notification stays pinned to its original attempt until the operator explicitly opens the current one. Compact screens show the inspector inline and limit indentation for nested tasks. The [target Machines view](../specs/mesh-team-redesign.md#product-surfaces) derives the discovery pulse from current availability and connection state independently of selection. Machines maps the local caller and up to six discovered peers per page, with service and state filters, map and list views, zoom controls and selection by peer ID. Workload and recovery overlays use team assignments, including the current worker after reassignment. Selecting a peer opens the same inspector beside or below the map. The Machines inspector requires a trusted service before inspecting projects. The graph uses names from the current catalog while decisions and launches bind to the peer ID. The handoff review identifies affected tasks, missing evidence and possible lost work. Canceled runs and unknown external effects stop recovery. Previous owners marked retired are historical.

- **Conversation** reads the current assigned MCP worker through the existing activity operation. It shows assistant replies from the last 20 activity entries, limited to 2,000 characters each. Pending questions and the latest decision confirmed in this mounted view are separate. It excludes private prompts, reasoning and unrelated lead history. Changing the active attempt, session or access clears retained details. There is no replicated chat archive.
- **Model and usage** reads the matching worker execution through `mesh_get_task_status`. New inbound records can retain the requested provider and model. The display separates the worker's observed provider and model from its latest usage report. Absent values remain unknown. No run cost is inferred from a launch preference or worker subtotal. Records saved with the retired gateway flag drop it on load.
- **View changes** in Evidence or Result checks the current candidate digest, run revision, project grant and Git ancestry. The project on the reviewing host must contain both commits. Only explicitly declared write paths can contribute to the preview. An unscoped project is denied. The preview covers up to 100 authorized text paths and 32 KiB of committed diff with filtering for sensitive files and lines. It excludes uncommitted changes and ambiguous file-to-directory paths. A refresh retains only the selection for the same candidate and project and checks access again before redisplaying the diff. The UI identifies omissions, truncation and superseded checks. Authorized artifacts show reference metadata only. Stock Paseo has no CI artifact download broker.

**Machine relationships.** [Map semantics](../specs/mesh-team-redesign.md#machine-connection-and-trust) apply to each local and remote peer and MCP service pair. The current `mesh.peers` response describes advertisements. A `mesh.paired` entry records local Paseo registration. Neither proves an active peer connection or reciprocal trust. A line requires current connection evidence for the exact pair of peer IDs. A solid line additionally requires current trust evidence in both directions. An inspection denial alone establishes neither connectivity nor trust. Existing policy checks still govern each operation.

**Manual pairing compatibility alongside [ADR-0009](../adr/0009-app-introduced-machines.md).** [ADR-0006](../adr/0006-consent-based-machine-connections.md) defines the consent model. **Connect** runs a connection check and, if the pair is reachable without a relationship, sends an offer. The bridge sends a random challenge to the advertised service using `mesh_peer_trust` over MCP. The bridge requires authenticated caller identity, matching service and local identity. Replies must match the challenge and exact endpoints. Remote operations are limited to check, offer, accept and withdraw. New connections carry no project shares or repository fingerprints. For compatibility, older clients explicitly offering projects may send up to 128 salted fingerprints. An offer creates an inbox entry only. Each fingerprint is the SHA-256 of the sorted pair of peer IDs and a normalized Git remote (host and path, lowercase, without credentials or `.git`). The salt prevents comparison across pairs. Only legacy match suggestions use fingerprints. The UI never preselects projects and RPC responses omit fingerprints. The recipient accepts the current request ID through the local operator RPC, which sends `accept` on a reverse call. The initiator records the acceptance at once. Within 10 minutes of a decline, an offer from the same machine gets a non-recording reply and the requester reports a recent decline rather than a policy failure. The map polls local evidence every four seconds, renewing active links after 15 seconds. Evidence expires after 30 seconds. Denied checks require explicit retry.

Remote transitions for Received, Confirmed, Declined, Withdrawn and Revoked send a Paseo notification that opens Machines on that peer. Notifications contain only the verified machine name. They never contain project names, IDs or fingerprints.

**Bridge admission.** The mesh policy routes Paseo between enrolled machines. The bridge refuses every inspection, task and A2A call from a caller that is not accepted (`accepted` or `mutual`) with `Connect to this machine first.` The relationship challenge itself stays open to authenticated peers. For an accepted caller, inspection, task admission, Agent Card skills and A2A submission use only the projects shared with that caller. Local operations without `X-Peer-Id` keep the host scope. The host scope is `allowedProjectIds` plus every per-machine share and serves local lead functions such as review, combination and release. The node attenuation deny used during the two-Mac bring-up is unnecessary once both hosts run this bridge.

Operator decisions, the trust level, the projects shared with that machine and the last eight transitions per pair are atomically replaced in private `peer-links.json`. Older rows migrate to **Run tasks without asking** when they had Full Access projects and to **Ask before each task** otherwise. A restart clears live evidence. Revocation clears the local decision before attempting remote withdrawal. A disconnected peer learns of the change on its next successful check. New unattended launches require a fresh reverse proof even between map updates.

Only a legacy-only pair with a saved **Run tasks without asking** decision and eligible host policy can request Codex Full Access. The receiving adapter derives the peer from the authenticated inbound task, checks the share, provider, trust level, fresh reciprocal decision and supported provider modes, then sets `modeId: "full-access"` without an interactive tool policy. A failed proof or unavailable mode blocks the privileged launch. A worker configured to deny unmatched tools cannot opt into this mode. Ordinary unattended launches require an automatic mode and deny unmatched tools. Full Access can reach files outside the project and use the network. Lowering the legacy level removes Full Access eligibility. Disconnecting prevents new launches and does not stop already-running agents. Existing plan, work ownership, recovery, release and native pairing gates remain independent.

**Two-Mac UI check (2026-12-16).** Both hosts reported the same running package after a plugin reload, with unchanged settings and prior packages retained. On Paseo Desktop, Overview showed a connected node, Teams showed the empty state and Machines displayed the remote MCP peer by name. Opening Services and access showed Discovery only after worker inspection was denied. This confirms discovery and the denial path. It gives no evidence of worker execution. The existing agent session lost its discovery tool on reload. The plugin registers tools on `agent.open.before`, so check agent tools in a newly opened session after updates.

**Live acceptance (#40) — blocked.** Release gate #17 remained open. Three independently enrolled, authorized hosts, a disposable execution project, external enforcement and explicit authorization for the fault experiment are required. AC1–AC9 have no live verdict for this increment. No peer was disconnected, no grants were widened and no live tasks were started. Compact and wide team results refer to simulated SDK layouts. They do not establish native phone or human visual approval.

### 4.5 Persistent agent teams (target)

**Target only.** The [agent teams specification](../specs/agent-teams.md) applies [ADR-0008](../adr/0008-persistent-agent-teams.md), [ADR-0009](../adr/0009-app-introduced-machines.md) and [ADR-0010](../adr/0010-machine-native-providers.md). Local harnesses cover parts of this target. The introduction below still requires Google discovery; it does not demonstrate hub-free collaboration.

```mermaid
flowchart LR
  App["Paseo app"] -->|"introduces"| MachineA["Mesh machine A"]
  App -->|"introduces"| MachineB["Mesh machine B"]
  MachineA <-->|"manifests, tasks, team state, bundles"| MachineB
  Team["Team (team state)"] --> Member["Team member"]
  Member -->|"placement"| Session["Session in own worktree"]
  Session --> MachineB
  Repo["Repository: project instructions"] --> Session
```

**Machines.** The plugin client registers each installation in the app's shared registry and asks each host, through its own RPC, for its mesh peer ID and Paseo server ID. Each host records the other as a mesh machine and confirms it with the existing `mesh_peer_trust` challenge. Without the registry, a host matches `useHosts()` server IDs against mesh peers and the other host confirms through a Paseo notification. Bridge admission in [`access.ts`](../../packages/mesh-core/src/mcp/access.ts) checks mesh machine membership instead of `peer-links.json` relationships. The trust levels, per-pair shares and fingerprints in `server/trust.ts` and `client/trust.tsx` are retired.

**Capabilities and placement.** Each machine builds its manifest from `paseo.providers.snapshot()`, configured tools and skills, hardware labels and bound repository IDs, and sends it only to mesh machines. Placement in [`delivery/placement.ts`](../../packages/mesh-core/src/delivery/placement.ts) filters by hard requirements and ranks by session continuity, existing clone, load and owner order. The receiving adapter re-checks before launch.

**Teams.** Team definitions and memory become team-state records under [ADR-0007](../adr/0007-distributed-team-state.md). A run in [`runs.ts`](../../packages/mesh-core/src/tasks/runs.ts) references a team and the revision it was approved with instead of embedding members. Project instructions are read from `.agentmesh/teams/<team-slug>.json` in the bound clone and combined with the team definition at launch. Sessions are labeled with team, member and task identities so an existing session can be continued.

**Repositories and transfer.** Repository IDs reuse the remote normalization in the plugin's [`server/trust.ts`](../../packages/paseo-plugin/server/trust.ts), moved into the core and without the pair salt. Code returns as a Git bundle verified by head commit and fetched under `refs/agentmesh/<run>/<task>`. Declared artifacts move in digest-verified, resumable chunks. Large payload support over the pinned node's peer streams is unverified; until it is, transfers keep the existing checkpoint limits.

**Providers.** `agent.open.before` returns no wrap. The gateway module, its settings and status display, and the Codex routing patch are removed. Launch modes follow the member's policy, preferring reviewed automatic modes. Usage comes from the worker's existing reports.

### 4.6 Three-Plane Architecture & Always-On Delivery Anchor (ADR-0012, target)

**Implementation status:** Phase 1 Delivery Anchor (`@agentmesh/core` `anchor/` kernel, `@agentmesh/anchor` CLI exposing **16** MCP tools, continuous worker loop, and stock `v0.4.0` compatibility) is live two-Mac Step 1D verified at `44a2300` ([Step 1D evidence](#step-1d-live-two-mac-chaos-evidence-2026-12-17)). Phase 2 (`#82`–`#84`, **19** Anchor tools, D1–D4) is implemented locally on `3fd2627` without live two-Mac sign-off (`Step 2D` `V2–V7` and `#55` pending); Phase 3 remains target architecture. [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) separates network transport, durable delivery continuity, and pluggable organization governance into three planes over upstream `google/agentmesh` `v0.4.0+` (pinned at [`2cd63a2`](https://github.com/google/agentmesh/tree/2cd63a2940231ab78ecb3b906af96bb149bce935)).

```mermaid
flowchart TB
  subgraph P3["Plane 3 - Pluggable Organization Strategies & Human Cockpit"]
    Teams["Persistent Agent Teams (ADR-0008, first strategy)"]
    Cockpit["Paseo Cockpit UI (Goals, Trajectory, Exceptions, Review)"]
  end

  subgraph P2["Plane 2 - Always-On Delivery Network Kernel"]
    Core["@agentmesh/core (Host- and Governance-Agnostic Kernel)"]
    Anchor["Always-On Delivery Anchor (Co-located with agentmesh-one)"]
    GitMirror["Off-Device Git Staging Mirror (refs/agentmesh/<run>/<task>/<attempt>)"]
    ArtifactStore["SHA-256 Artifact Store (<512 KiB chunks)"]
    Anchor --- GitMirror
    Anchor --- ArtifactStore
  end

  subgraph P1["Plane 1 - Network & Zero-Trust Substrate (google/agentmesh v0.4.0+)"]
    Relay["agentmesh-one (NAT-Piercing Relay + Control Plane)"]
    Services["mcp:// · a2a:// · acp:// · egress:// (libp2p QUIC/TLS, Biscuit + Datalog)"]
  end

  P3 -->|"Goal, criteria & strategy events"| Core
  Core <-->|"Heartbeat leases, epochs & milestones"| Anchor
  P2 -->|"Class A/B execution & verification"| P1
```

- **Always-On Delivery Anchor & `<512 KiB` chunked transfer:** Co-located with `agentmesh-one` (small VPS, Cloud Run, or always-on host), the Anchor concretely realizes [ADR-0005](../adr/0005-exclusive-coordinator-succession.md) as the single linearizable authority. At `44a2300` (Phase 1, live-verified), it exposes **16** MCP tools (`7` operator operations including `anchor_readmit_worker`, `4` worker operations, `4` reads, plus `anchor_put_artifact_chunk`) and holds authoritative Goal, Run, Task, and Attempt state, monotonic fencing epochs, heartbeat leases, an off-device Git staging ref mirror (`refs/agentmesh/<run>/<task>/<attempt>`), and a SHA-256 content-addressed artifact store transferring payloads in `<512 KiB` chunks (safely below upstream `google/agentmesh` `#1091`'s 1 MiB stdio MCP reply ceiling). Phase 2 (`#82`, locally implemented on `3fd2627`) expands the Anchor to **19** MCP tools (`+anchor_claim_verification`, `+anchor_submit_verdict`, `+anchor_list_workers`), adds `role: "execution" | "verification"` to `LeaseToken`, and extends Watchdog lease expiry checks to `verifying` leases.
- **Effect-class isolation & autonomous lease-fenced failover:**
  - **Class A (safe/isolated work):** Coding, refactoring, builds, unit/integration tests, and code review run in isolated worktrees or sandboxes with read-only `egress://`, write strictly to attempt-scoped Git refs (`refs/agentmesh/<run>/<task>/<attempt>`), and push milestone commits continuously off-device. On heartbeat/lease expiry, the Anchor atomically increments the fencing epoch and auto-dispatches a replacement attempt on an eligible online worker from the latest pushed milestone ref with **zero human stop confirmation** (`Waiting for stop confirmation` is retired for Class A work in Phases 1–3). Late writes from returning stale workers are rejected or archived harmlessly.
  - **Class B (irreversible/external mutations):** Pull request creation/updates, branch merges, deployments, and external writes are strictly fenced by the current Anchor epoch, short-lived attenuated Biscuits, and `egress://` policy enforcement. Partitioned or stale workers are cryptographically unable to mutate Class B targets.
- **Autonomous verification loop, bounded repair & Cockpit UI (`#82`–`#84`, locally implemented on `3fd2627`; live `Step 2D` / `#55` pending):** Workers execute inside sandboxed guardrails without per-tool permission popups. Completed Class A execution feeds an independent verifier against executable acceptance criteria under the confirmed D1–D4 design:
  - *Execution (`D1`, `#83`):* `hybrid` default (structured `argv` commands in a clean isolated worktree with `shell: false` and Git hooks disabled, plus optional independent agent review), alongside `command_only` and `agent_only`.
  - *Node isolation (`D2`, `#82`, `#83`):* `prefer_different_peer` default (`verifierPeerId !== producerPeerId` whenever another fresh online matching worker exists; sole-worker fallback uses a fresh isolated worktree session on the same peer and labels `same_peer_fresh_worktree` across Verdict, audit, and UI), alongside optional `strict_different_peer`.
  - *Bounded repair (`D3`, `#82`):* `maxRepairRounds = 2` default, counted independently from crash/lease retries (`maxAttempts = 3`), capping total attempts at `(maxRepairRounds + 1) * maxAttempts` within `maxWallClockMs`.
  - *Exception-only escalation & Cockpit (`D4`, `#82`, `#84`):* `anchor_resolve_escalation` handles all 5 escalation kinds (`budget_exhausted`, `business_ambiguity`, `policy_conflict`, `class_b_approval`, `result_review`); Overview is the default of four global destinations under amended D4 with `{ goalId, escalationId }` deep links and `settings.tsx` Anchor configuration and local identity inspection.
- **Stock `google/agentmesh` `v0.4.0` compatibility:** Removes the mandatory custom Go node barrier (`patches/agentmesh-node-peer-binding.patch`) by upstreaming `target_peer_id` AND supporting a verified stock-`v0.4.0` compatibility mode that pairs node-verified `X-Peer-Id` with Anchor-signed lease/epoch tokens — selectively reusing the Ed25519 envelope, durable `(sender, requestId)` deduplication, and removal tombstone patterns preserved on local branch `archive/hub-free-spike`.
- **Node IP-change resilience (`#85`):** Works cleanly on stock `google/agentmesh` `v0.4.0` via local self-healing in `@agentmesh/core` (`AgentMeshClient` adaptive backoff, `os.networkInterfaces()` fingerprint watcher, throttled `/debug/network-info` + `/debug/mesh-info` inspection, zero-raw-IP `diagnoseNode` / `analyzeNodeNetwork`), `@agentmesh/anchor` (`node-resilient.sh` supervisor wrapper), and `@agentmesh/paseo` (`nodeNetwork` event stream, Cockpit warning banner, `doctorRpc`, zero-reload `unready -> ready` Bridge recovery). We will not file upstream requests or PRs to Google; optional Go-runtime OS interface-watcher patches are specified for a self-maintained fork (distinct repo name avoiding `yaurora/agentmesh` collision) in [`fork-ip-change-design.md`](fork-ip-change-design.md) without breaking stock `v0.4.0` compatibility. **Status:** implemented and locally verified (`npm run typecheck` exit `0`, `460/460` Seam 1/2 repository tests); live two-Mac Wi-Fi/hotspot/VPN switch verification remains pending.
- **Onboarding & Plane 3 separation:** [ADR-0009](../adr/0009-app-introduced-machines.md) remains the fast-path onboarding UX for Paseo app hosts while Plane 2 also admits non-Paseo `acp://` headless workers and `a2a://` experts on the owner's `google/agentmesh`. [ADR-0008](../adr/0008-persistent-agent-teams.md) Persistent Agent Teams live in Plane 3 as the first pluggable organization strategy, and [ADR-0007](../adr/0007-distributed-team-state.md) multi-writer state is scoped optionally to Plane 3 team config and memory rather than Plane 2 Goal/Run/Task/Lease authority.

### Step 1D Live Two-Mac Chaos Evidence (2026-12-17)

Live two-Mac acceptance for `#77`, `#78`, `#79`, `#3`, and `#56` passed across scenarios **S1–S7** under [`docs/runbooks/step1d-live-chaos.md`](../runbooks/step1d-live-chaos.md), followed by full teardown on both hosts.

- **Build & versions:** `feat/delivery-network-v2` @ `44a2300` (incorporating live validation fixes `e483b44` Bearer-only local MCP readiness probes on Anchor server, `f23acff` `package-lock.json` sync for `@agentmesh/anchor`, and `44a2300` operator-only `anchor_readmit_worker`), Node `v24.18.0` / `v24.21.0`, official stock `google/agentmesh` `v0.4.0` (`stockV04: true`, SHA-256 checksum verified), Paseo `0.21.5`.
- **Topology:** Physical Mac B (`agentmesh-one --tunnel cloudflare --no-join-token`, `agentmesh-anchor`, Cockpit, Worker B) ↔ physical Mac A on a phone hotspot (separate NAT confirmed via distinct SHA-256 public egress hashes and `tailscaleActive: false`).
- **S1 (`#77`, `#3` — Stock `v0.4.0` + Separate-NAT Discovery & Header Stripping):** Mac B Cockpit `verify-node` passed (`ok: true`: `ready_identity 706 ms`, `discovery 137 ms`, `evidence 1 ms`, `anchor_list_goals 20 ms`, `caller_header_stripped 10 ms`, `spoof_rejected 10 ms`). Negative check with a mismatched 59-char anchor key failed closed (`exit 1`, `ok: false`, `17 ms`). Mac A (`--reachability private`) joined via Cloudflare Tunnel, discovered `mcp://anchor`, and confirmed `/p2p-circuit`.
- **S2 (`#78` — Chunked Transfer & Mirror Integrity):** `s2-chunk-probe` passed (`ok: true`, `totalBytes: 1600000`, `totalChunks: 7` at `256 KiB` per chunk, SHA-256 digest verified, `uploadMs: 41`, `downloadMs: 124`).
- **S3 (`#78`, `#79`, `#3` — Abrupt `kill -9` Crash & Autonomous Epoch 2 Failover):** Across two `120s TTL + 15s grace` crash cycles where Mac A was physically terminated via `kill -9` immediately after Milestone 2, Anchor automatically expired Epoch 1 and incremented to `epoch: 2` (`~136.5s`, zero human stop confirmation). Mac B `resumer` restored the Milestone 2 bundle, pushed Milestone 3, and completed Attempt 2; Anchor promoted `refs/agentmesh/accepted/...` and the full 40-char `acceptedHeadSha` (`goal.status: completed`). Primary checkouts remained clean at base commit (`work/` empty on Mac B; orphan linked worktree pruned on killed Mac A during teardown).
- **S4 (`#79` — Offline Self-Stop & Live `409 EPOCH_FENCED` Rejection):**
  - *S4a (`30s TTL + 5s grace`, `--offline-after-ms 0`):* Mac A pushed M1–M2, remained offline past expiry, emitted `lease_expired_offline` (`exit 0`), and Mac B `resumer` completed Epoch 2 (`goal_completed`, `exit 0`).
  - *S4b (`120s TTL + 15s grace`, `--mode zombie`):* Mac A pushed M1–M2, Mac B Cockpit executed `anchor_remove_worker` followed by `anchor_readmit_worker` (`44a2300`), Mac B `resumer` completed Epoch 2 (`goal_completed`, `exit 0`), and Mac A's live heartbeat over Cloudflare Tunnel received signed HTTP `409 EPOCH_FENCED`, emitted `fenced`, and exited `0`.
- **S5 (`#78`, `#79` — Class B Fail-Closed Guardrails & Anti-Replay):** `s5-classb` passed (`ok: true`, `preApprovalDenied: true` (`403`), `pendingAfterRestart: true` (`0o600`), `replayBlocked: true` (`409`), `sideEffectCount: 2`, `receiptVerified: true`). Live Paseo Desktop notification UI visual review remains open; the simulated Seam 2 harness covers notification payload bounds (`<= 1,024` bytes).
- **S6 (`#78` — Anchor `SIGTERM` Restart Continuity):** Graceful `SIGTERM` cleanly released `anchor.lock` (`locked: false`, `goals: 7`, `tasks: 7`, `runningAttempts: 0`), Anchor restarted cleanly (`locked: true`, `goals: 7`, `tasks: 7`), and post-restart `verify-node` passed (`ok: true`, `712/155/1/22/11/10 ms`).
- **S7 (`#56` — Isolated Candidate Packaging):** Isolated `package-check` passed (`ok: true`, `dryRunPackOk: true`, `sha256: 6ec5d9d18e509355433c3a5d8e45fed506a87940e51394fc35f575135597d9a5`), leaving `dist/paseo/` untouched (`51` entries unchanged). Live `verify-paseo.mjs` install probe remains separate.
- **Still open:** Live Windows ACLs, direct Tailscale pairing, live Paseo Cockpit UI human visual sign-off (`#55`), live `verify-paseo.mjs` install probe, three-host acceptance (`#40`), live Phase 2 `Step 2D` (`V2–V7`) sign-off, and Phase 3 work.

### 4.7 First-Use Zero-Terminal Onboarding & P0-First Boundaries (Target)

*Target design ([modular specs `MS01`–`MS10`](../specs/mesh/README.md), [PRD FR-8.3](../product/prd.md#fr-8-setup-config-generation--diagnostics), [ADR-0012 addendum](../adr/0012-delivery-anchor-and-autonomous-failover.md#addendum-default-temporary-first-use-network-2026-12-18)). Outage failover across whole-host loss remains unsolved on `f7c3711`. Separates target design from local `3fd2627`/`dbadb48`/`f7c3711` code, `44a2300` independent-Anchor Step 1D checks, `2026-12-18` single-host, four-peer loopback, and local portable-recovery checks below, the `2026-12-18` local `ClassAHandoff` loopback run below, and `50257321781` Git preview startup.*

- **Decentralized continuity & superseded `etcd` proposal ([ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md)):** Target eliminates any irreplaceable physical host, including simultaneous mid-run loss of creator, enrollment/control, sole original router, original Anchor, and milestone store. *([ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 physical `etcd v3` Raft cohort was superseded by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) on 2026-12-20; no `etcd` cluster or Hub startup block is mandated.)* Authoritative takeover still requires recoverable cross-domain data with an eligible executor, a verified authenticated route (distinguishing control-plane HTTPS from `/mesh/` router availability, where zero live routers return `503` vs. observed sole-Anchor `502`), elapsed lease grace, and exclusive decision authority simultaneously, preventing stale owner overwrites, split-side authorization, or timeout elections. Whenever any prerequisite is missing, automatic takeover stays blocked fail closed.
- **Durability stages, lease expiry & planned offline work:** Five durability states remain strictly distinct (`saved`, `synced`, `recoverable` proved by independent full-context restoration across two physical failure domains with a revision-bound signed receipt, `verified`, `delivered`), transferring multi-chunk `<512 KiB` evidence without a 1-chunk total cap and keeping pre-export secret filters + hook-free bundle validation intact. When authority is unreachable (including 2-node splits or sole-Anchor outage), protected workers stop strictly at lease expiry (grace only delays authority-side reassignment) while reassignment, publication, and Class B writes stay blocked and activation never promises unavailable failover. **Planned offline local candidate work (not implemented):** separately pre-authorized, scoped, isolated, time- and budget-limited local candidate work may run on a dedicated candidate branch without claiming task ownership, shared writes, or delivery, keeping both candidates on rejoin after revocation checks for explicit reauthorization and independent verification.
- **First-use install-only contract, trust gates & Class B host-loss fencing:** On clean Macs (`01`–`06`, `09`–`10`), users only install `@agentmesh/paseo` with zero manual terminal, path, service config, key, daemon, or recovery steps. The plugin automatically prepares an ordinary-PC local private network (no paid service), delivers an enrollment-capable runtime (`503` `/readyz` allowed pre-enrollment), seeds catalog-only deny-by-default policy, avoids LAN IP pinning, separates five trust checks (enrollment, [ADR-0009](../adr/0009-app-introduced-machines.md) relation, explicit project access, separate execution consent, separate Class B consent), and recovers owned processes plus missed signing key rotations only via authenticated same-authority continuity (leaving explicit/existing external defaults untouched with no replacement of trust records, silent network substitution, or external takeover, and surfacing third-party diagnostics across five Cockpit tabs). Because local Anchor Class B guard files do not survive host loss, target Class B delivery commits intent, approved commit, epoch, operation ID + digest, and approval bound to that exact operation, commit, and valid epoch (never generic per-epoch approval) across surviving storage pre-execution paired with receiver/`egress://` fencing (`egress://` enforcement target, not delivered on `f7c3711`) and blocks auto-replay or blind retry across unknown outcomes until reconciliation.
- **P0 evidence (`2026-12-18`, macOS `arm64`, single-host and loopback lab probes — not `P4` or full host takeover):**
  - *Vertical proof (`scripts/first-use.mjs`):* On `dbadb48`, verified stock `google/agentmesh` `v0.4.0` `agentmesh_Darwin_arm64.tar.gz` against its pinned official release digest (mismatched archive rejected pre-extraction), bootstrapped a fresh loopback-only `agentmesh-one` with four distinct single-use enrollments, confirmed node restart preserved the same Anchor peer, required `system://mesh.catalog` read alongside `mcp://anchor`, and passed a signed deterministic V2 fixture (two candidates, two verdicts, different verifier: first fails, repair accepted) while worker `listWorkers` failed closed (`403 FORBIDDEN`). In a separate stock four-peer loopback lab run, a pre-attached second router and Anchor survived loss of the producer node and `agentmesh-one`, restoring Milestone 2 in Epoch 2. After the Epoch 2 goal was accepted, the authorized operator read its accepted Git head, then closing the only Anchor and its node made the same pinned read return HTTP `502` even while the operator stayed attached to the surviving router (sequential after completion, no full-host live proof). Lab wildcard targets and shared roles are never suitable for deployment.
  - *Local portable recovery proof (`2026-12-18`, `packages/mesh-core/src/anchor/checkpoint.ts` and `scripts/first-use.mjs`):* On `2026-12-18`, the tightened local four-peer stock `v0.4.0` loopback run passed (`ok: true`, `cleaned: true`). This single-host run uses simulated domains (`domains: "simulated"`, `physicalProtection: "unproved"`). Physical host loss remains untested, and it settles no release or new protocol:
    1. *Pre-shutdown capture & separate trusted pins:* Before worker and `agentmesh-one` shutdown, Milestone 2 is captured as a signed portable checkpoint (with no leases or private keys) and transferred via signed mesh blob (`transfer: "signed-mesh-blob"`) while receiver-trusted pins are saved separately on survivor disk (pinning the producer peer ID and public-key fingerprint, requiring receiver separation from both producer and anchor domains without assuming producer and anchor must be distinct).
    2. *Live-Anchor takeover then post-completion sole-Anchor `502`:* Killing producer and `agentmesh-one` with a surviving pre-attached router and live Anchor completes Epoch 2 (`acceptedEpoch: 2`, confirmed goal readable). Closing the sole Anchor and its node sequentially after completion then makes the same pinned read return HTTP `502` (`confirmedGoalReadable: false`) while attached to the surviving router (`routerAttached: true`).
    3. *Source removal & isolated local restore:* After all source repositories, worker, and Anchor directories are removed (`sourceReposRemoved: true`), the survivor reloads its trusted pins from disk (`pinsReloaded: true`), restores Milestone 2 (`restoredMilestone: 2`), and verifies the pin-bound receipt (`receiptVerified: true`). The verified receipt grants no execution authority (`executionAuthority: false`) or automatic failover.
    4. *Bounded prototype limits:* Git history and evidence are scanned for known credential patterns, unsupported link entries are rejected, Git object content and evidence are each capped at `8 MiB`, and this prototype provides no general-purpose backup guarantee.
  - On `2026-12-18`, the stock `v0.4.0` four-peer local loopback `midRunCase` (`packages/mesh-core/src/anchor/{handoff,handoff-votes,service,worker-client}.ts`, `scripts/first-use.mjs`) passed (`ok: true`, `cleaned: true`, `domains: "simulated"`, `physicalProtection: "unproved"`). `ClassAHandoff` pinned one Epoch 1 Class A task across four distinct identities, guarded managed Anchor mutations with generation-chained majority compare-and-swap over three fixed local witness directories (`vote.json`, `vote.lock`), and ran automatic signed mesh blob replication (`uploadBlob`/`downloadBlob` plus independent owner-only restore) on each milestone with no pre-loss surrender. After two automatic transfers (`replicated: 2`), the producer and the in-process Anchor service went offline (the Anchor service stopped while `agentmesh-one`, the producer node, and the Anchor's `agentmesh-node` were killed), and the lab removed their data directories plus one of three witness directories (`originalStoresRemoved: true`, `voterRemoved: true`). The surviving peers verified each other over the remaining shared router (`sharedRouter: true`, `mutualPeerEvidence: true`). After lease expiry and grace (`graceUntil`), a pre-authorized successor passed live readiness checks, restored Milestone 2 in a fresh detached checkout (`core.hooksPath=/dev/null`), and committed Milestone 3 at Epoch 2 inside `writeScope` (`continuations: 1`, `m3Committed: true`). Replaying the continuation request failed closed (`409 EPOCH_FENCED`, `staleDenied: true`), and no `refs/agentmesh/accepted` ref was created (`accepted: false`).
  - This fixed-cohort local prototype uses crash-only local filesystem witnesses with no membership repair, rollback protection, or network consensus. A blocked partial witness write (`pending` flag) or lost majority fails closed (`503 UNREADY`) and may require manual recovery, while a consumed one-shot decision allows no retry even after a crash. The trusted successor host supplies live router, peer-evidence, admission, sandbox, and clock checks, and continuation requires both the operator replica disk and an agreeing witness majority to survive. It creates no stock Anchor lease or Class B effect, changes no consent rules, and provides no proof of physical host loss, general high availability, election protocol, or production readiness.
  - *SDK, supervision & packaging probes:* In a separate isolated Paseo `0.21.3` SDK probe, an inert child exited on normal reload/disable, while delayed cleanup exceeding `2s` left an orphan (explicitly removed). Stock macOS service label `com.google.agentmesh.node` is shared and cannot assume ownership. Current discovery requires an enrolled identity, Quick Tunnel is ephemeral, and prior separate-NAT `#77` results remain transport evidence only. Publication match: `3fd2627` installed and reloaded in isolated Paseo `0.21.3` matched ([run `50257321781`](https://github.com/yaurora/agentmesh/actions/runs/50257321781)). Record actual code versions and protocols on both ends before attributing peer absence.
  - *Clean install on Apple Silicon macOS.* In an isolated Paseo `0.21.3` profile, installing the packaged plugin downloaded the pinned stock `v0.4.0` archive. The plugin checked the archive digest before extraction and verified both executables before launch. The loopback hub and node attached to one router, with catalog access only and no published services. The plugin returned `runtime: "private"` and kept the same Peer ID on reload. A separate client test covers the `LOCAL ONLY` label. No remote join, pairing, execution or deployment occurred.
  - *Selection and trust.* An explicit node selection takes precedence. The first activation respects an existing platform node directory. A later directory cannot displace a saved private identity. External outages never trigger another enrollment or a switch to a fresh network. The published preview `3fd2627` and other platforms still require an external node.
  - *Owned recovery.* The stock-binary test in [private-mesh.test.ts](../../packages/mesh-core/test/private-mesh.test.ts) left the node offline while the local hub rotated signing keys and confirmed the old key had expired. The supervisor checked the saved authority, router, restricted policy, databases and prior enrollment. The same approved node proved possession of its key, obtained fresh credentials and reattached to the same router. Separate tests confirmed automatic child restart, removal of a plaintext enrollment token after hub failure, and safe retry of an unfinished installation. Retry requires a matching owner marker and a recognized set of files. A conflicting listener on the saved loopback port blocks startup before any credentials are sent. The supervisor never kills an unknown process or changes the enrolled URL.
  - *Still open:* Verified Paseo-native multi-host discovery/execution (`PN-01`–`PN-04`, with remote Git entry blocked on `0.21.3`), verified two-installation enrollment with an authorized actual provider result (for the legacy/non-Paseo `google/agentmesh` track), a physical LAN address change combined with a missed rotation (`MS04-07`), full whole-host loss takeover with independent survivors without `etcd` (outage unsolved; [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) `etcd v3` deployment retired by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md)), production supervision, security review, `P4` before `V2–V7`, and the separate whole-host loss gate required to claim decentralized survivability.

---

## 5. Dual-Protocol Design (A2A 1.0 + MCP)

### 5.1 Inbound & Outbound A2A 1.0 (`a2a://paseo-a2a`)

`google/agentmesh` fetches `/.well-known/agent-card.json` from `target_url` and rewrites interface URLs to `/mesh/<peer-id>/a2a/<name>/...`. The bridge serves an A2A 1.0–compliant server with:

- **Agent Card (`GET /a2a/.well-known/agent-card.json`):**
  - Advertises a 1.0 `JSONRPC` interface, `streaming: true`, `pushNotifications: false` and `code-task:<projectId>` skills derived from allowlisted projects. Requests select a project via `metadata.projectId`.
- **Inbound JSON-RPC (`POST /a2a`)** supports `SendMessage`, `SendStreamingMessage`, `GetTask`, `SubscribeToTask` and `CancelTask`. The table below uses normalized state names. JSON task states use the `TASK_STATE_*` enum.
- **Task State Mapping:**

| Paseo / Host Agent State | A2A 1.0 Task State | Notes |
| :--- | :--- | :--- |
| Spawn queued / worktree creating | `submitted` | Immediate response; never blocks |
| Agent turn running | `working` | Streams progress/status updates via SSE (M3) |
| Pending permission or agent question | `input-required` | Includes structured permission metadata; caller can approve/deny or answer |
| Turn settled (`succeeded`) | `completed` | Includes summary + Git branch/SHA/diff artifacts |
| Turn failed or process crashed | `failed` | Includes sanitized error diagnostics |
| Canceled by caller or operator | `canceled` | Triggers `cancelAgent()` on callee |

- **Outbound A2A 1.0** accepts rewritten `JSONRPC` and `HTTP+JSON` interfaces. The client validates the path under the selected peer and service, ignores the card's authority and connects only through the local node. It streams when advertised and uses bounded polling for non-streaming tasks or interrupted streams with a known task ID.
- **Git artifacts** require an allowlisted workspace sharing the project's real Git common directory. `git diff HEAD` captures tracked changes only. Hidden, credential-like and binary paths are skipped. The patch includes at most 100 eligible paths and 32 KiB of text, with truncation indicated. Secret-pattern filtering is best effort. Only allow projects whose changes may be shared with the caller.

### 5.2 Inbound & Outbound MCP (`mcp://paseo`)

The loopback MCP endpoint (`POST /mcp`, Streamable HTTP) exposes structured tools for peer Paseo/Orca nodes:

- **Discovery & read:** `mesh_node_info`, `mesh_list_projects`, `mesh_list_workspaces`, `mesh_get_task_status`, `mesh_get_task_activity`
- **Execution:** `mesh_create_workspace`, `mesh_spawn_agent`, `mesh_send_prompt`, `mesh_cancel_agent`, `mesh_respond_permission`
- **Callbacks:** `mesh_deliver_callback` (idempotent by `(meshTaskId, seq)`; validates caller `peerId` matches `record.calleePeerId` before waking the local caller agent)
- **Hybrid pairing (opt-in):** `mesh_request_host_pairing`

### 5.3 Sequence: Async Delegation, Permission Escalation & Completion Wakeup

```mermaid
sequenceDiagram
  participant UserA as User / Agent A (Laptop)
  participant PluginA as Paseo Plugin A
  participant Mesh as google/agentmesh
  participant PluginB as Paseo Plugin B (Build Box)
  participant AgentB as Worker Agent B

  UserA->>PluginA: mesh_spawn_task(peer=B, project="billing", worktree=true, prompt)
  PluginA->>PluginA: Persist MeshTaskRecord (state=submitted)
  PluginA->>Mesh: POST /mesh/peerB/mcp/paseo (mesh_spawn_agent + meshTaskId)
  Mesh->>PluginB: Authenticated request over Noise libp2p
  PluginB->>PluginB: Validate project allowlist + policy
  PluginB->>AgentB: Create git worktree + spawn agent
  PluginB-->>PluginA: 200 OK { remoteTaskId, agentId, workspaceId }
  PluginA-->>UserA: Returned handle immediately (Agent A ends turn)

  Note over AgentB: Runs tests and edits code for several minutes

  AgentB-->>PluginB: agent.permission.before (needs approval)
  PluginB->>Mesh: POST /mesh/peerA/mcp/paseo (mesh_deliver_callback, state=input_required)
  Mesh->>PluginA: Callback delivered
  PluginA->>UserA: Queue wakeup / notify user -> approve or deny
  PluginA->>Mesh: POST /mesh/peerB/mcp/paseo (mesh_respond_permission)
  Mesh->>PluginB: Forward decision to Paseo permission API

  AgentB-->>PluginB: agent.turn.after (settled)
  PluginB->>PluginB: Collect summary + git branch/commit/diff stats
  PluginB->>Mesh: POST /mesh/peerA/mcp/paseo (mesh_deliver_callback, state=completed)
  Mesh->>PluginA: Callback delivered
  PluginA->>UserA: paseo.agents.ref(callerId).send(summary, { activeTurnBehavior: "queue" })
```

---

## 6. Hybrid Native Paseo Host Pairing Flow

Native Paseo pairing upgrades a mesh-discovered Paseo peer into a first-class Paseo Connected Host (enabling native diffs, `<AgentChat>`, terminals, and `paseo.hosts.client(serverId)`) **without** ever broadcasting credentials into mesh discovery metadata.

```mermaid
sequenceDiagram
  participant Op as Operator in Paseo UI (Node A)
  participant PluginA as Paseo Plugin A
  participant Mesh as google/agentmesh
  participant PluginB as Paseo Plugin B

  Op->>PluginA: Click "Pair Native Host" on Peer B
  PluginA->>Mesh: POST /mesh/peerB/mcp/paseo (mesh_request_host_pairing)
  Mesh->>PluginB: Policy-checked request (requires pairing role/grant)
  PluginB->>PluginB: Check pairing.mode != "off" and operator policy
  alt Shared Tailscale enabled on Peer B
    PluginB-->>PluginA: { transport: "tailscale", connection: "ws://100.x.y.z:6767", serverId }
  else Paseo E2EE relay pairing enabled
    PluginB->>PluginB: Run paseo daemon pair --relay --json
    PluginB-->>PluginA: { transport: "paseo-relay", connection: "https://app.paseo.sh/#offer=...", serverId }
  end
  PluginA->>PluginA: context.paseo.hosts.add({ connection, label, sourceKey: "agentmesh:" + peerId })
  PluginA-->>Op: Peer B now available as native Paseo Connected Host
```

Pairing defaults to `off`. The callee requires a trusted caller ID and refreshes peer evidence. In `manual-approval`, explicit entries in `approvedPeerIds` remain authorized until removed. A configured Tailscale URL has priority. With no such URL, explicit `relay: true` permits a fresh relay offer. Running `paseo daemon pair --relay --json` can enable relay on the daemon. The plugin provides no expiry guarantee for the offer. Keep it secret. In `tailscale-trusted-roles`, require an evidence role in `trustedRoles` and a configured Tailscale URL. This mode cannot grant a relay offer.

`mesh.unpair` removes the local host registration. Remove a manual grant separately on the callee to prevent re-pairing.

**Identity pinning invariant:** Subsequent pairing refreshes MUST NOT pass `replaceIdentity: true` automatically. A changed server ID prompts operator verification. The daemon retains the exact offer in memory for 60 seconds. Confirmation requires the server ID and a single-use confirmation ID bound to that peer, service, registration and prior pin. Never fetch another offer during confirmation. If Paseo reports a different server ID after registration or no server ID after explicit identity replacement, request immediate disablement and fail the operation. The SDK cannot atomically assert the expected server ID during registration.

---

## 7. Paseo Plugin Wiring Details (`packages/paseo-plugin`)

Verified against Paseo `0.21.3` (`@getpaseo/plugin@0.21.3`, `@getpaseo/client@0.21.3`).

### 7.1 Server Entry (`index.server.ts`)

The host settings schema is version 3. Clean startup uses `mesh.paseo-nodes` independently of the optional Google wiring below. A disabled Google integration registers no Google task tools or listener.
- **Startup & `PaseoApi` lifecycle:**
  - Load non-secret host-scoped settings via `server.registerSettings(meshSettings)` (`scope: "host"`, `version: 3`, complete defaults on `{}`). Keep `bridge.token` strictly in a `0600` daemon-local file outside `defineSettings` (Paseo settings are plain host JSON, not a secret vault).
  - Resolve and cache the absolute path of `agentmesh-node` (explicit setting override or `PATH` lookup). Use `paseoPath` or the daemon's `PATH` for the `paseo` CLI.
  - Initialize `AgentMeshClient` + `MeshTaskStore`, start the loopback bridge HTTP server (`127.0.0.1:<port>` with bearer token validation), and start the low-frequency background peer-cache refresh & task reconciliation loop.
  - **Headless cold-start `PaseoApi` strategy:** Because `PluginServerContext` in Paseo `0.21.3` does not expose `server.paseo` at `contribute(server)` startup (`paseo` is supplied inside hooks, RPCs, subscriptions, and agent tools), `PaseoRuntimeAdapter` captures the subprocess's shared `PaseoApi` on the first callback and lazily connects a dedicated `@getpaseo/client` instance to the local daemon (resolved via `paseo daemon status --json` or configured loopback endpoint) if an inbound mesh HTTP request arrives before any Paseo callback fires. Both the bridge server and any lazy client are disposed in the async cleanup function returned by `contribute(server)`.
- **Hook — `agent.open.before` (waiting, 30 s hard ceiling, `< 250 ms` p95 target):**
  - Read cached `agentmesh-node` readiness (never block session open on network discovery).
  - Never `await` writes to the opening agent (`setMetadata`, `setLabels`, etc.) inside `agent.open.before` (would deadlock until the 30 s hook timeout).
  - Return no launch wrap ([ADR-0010](../adr/0010-machine-native-providers.md)); leave another plugin's `request.wrap` unchanged.
  - **Interactive-only injections:** Skip tools, MCP servers, and system prompts when `request.purpose === "history"` or `request.background` (when opted out):
    - Attach tools through Paseo when `request.capabilities.tools` is true. **Pi exception (Desktop 0.21.3):** a live interactive open reported `tools: false` and `appendSystemPrompt: true`. The adapter reports no general MCP server support, but Paseo delivers plugin tools through its own MCP integration. Offer the same definitions to Paseo for Pi, never a separate server to bypass policy. Respect disabled names and collisions; Paseo controls delivery. A fresh Pi session used code mode to discover the named peer.
    - If `exposeRawMeshMcp` and `capabilities.mcpServers` are enabled, add raw MCP only without a requested or existing wrap or name collision. Require the configured node's owner-only Unix socket at open; omit on TCP/Windows. Pass `mcp-stdio --data-dir <resolved-node-directory> --auto-start=false`. Upstream [stdio transport](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/cmd/agentmesh-node/mcp_stdio.go#L113-L143) can select HTTP if the socket disappears before process startup; the launch check is not a transport lock.
    - When discovery is attached and `capabilities.appendSystemPrompt` is true, preserve existing prompts and identify the Paseo MCP server (`mcp__paseo` in code mode). Call `mesh_discover_peers` first, then use `mesh_recommend_workers`, `mesh_spawn_task` and `mesh_task_status` as applicable and enabled. Match the verified host label and supplied exact peer ID. Do not run the standalone CLI, infer peer availability from DNS/SSH, or substitute local work. Stop if discovery is unavailable.
    - An advertised service can deny inspection. For authentication or policy denials, `mesh_recommend_workers` preserves the excluded peer ID and reason and adds safe guidance for the affected service. Stop work on that target. Project access and worker availability remain unverified. A denial alone cannot establish the trust mode or justify broadening it.
- **Observation hooks (non-waiting):**
  - `agent.turn.after`: Ignore deprecated `event.timeline` (`[]`); fetch the settled turn via `paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`, filter entries where `entry.turnId === event.turnId`, extract final assistant summary + Git status, and emit completion into `@agentmesh/core`.
  - `agent.permission.before` / `agent.permission.after`: Forward pending permissions across all five Paseo kinds (`tool`, `plan`, `question`, `mode`, `other`), leveraging Paseo's ~20 s parent-notification grace period; resolve via `paseo.agents.ref(agentId).respondToPermission({ requestId, response })`.
  - `agent.close.after` / `agent.archive.after`: Reconcile unexpected termination and notify callers.
- **Agent cancellation (`cancelAgent`):** Because `PaseoAgentHandle` in `@getpaseo/client@0.21.3` does not expose `cancel()`, `PaseoRuntimeAdapter.cancelAgent` runs `execCommand(absPaseoPath, ["agent", "stop", agentId, ...])` to interrupt a running turn cleanly without deleting history/worktrees (and calls `paseo.agents.ref(agentId).archive()` only when `archive: true` is requested), failing closed on error.
- **Wakeups & notifications:** Always wake calling agents with `paseo.agents.ref(callerAgentId).send(summary, { activeTurnBehavior: "queue" })` (non-agent callers default to `"interrupt"`). Handle all four `server.notifications.send(...)` outcomes (`sent`, `suppressed` with `reason: "focused"`, `deduplicated`, `rate_limited`) and stay within 1,024 UTF-8 bytes each for `open` and `data`.
- **RPC & Subscriptions (`defineRpc` / `defineSubscription`):** Use one lowercase namespace (`mesh.status`, `mesh.peers`, `mesh.task-action`, `mesh.respond-permission`, `mesh.pair`, `mesh.paired`, `mesh.unpair`, `mesh.doctor`, `mesh.generate-node-config`, and subscription `mesh.events`). Async subscription handlers MUST return a cleanup function (returning `undefined` closes immediately) and fan out from a single shared internal event bus rather than creating per-subscriber pollers.

### 7.2 Client Entry (`index.client.tsx`)
All components use React Native primitives + Paseo UI kit (`@getpaseo/plugin/client/ui`) + theme tokens (`theme.colors.*`, `theme.fontSize?.<token> ?? <fallback>`, `layout.compact`) with zero DOM globals outside `client/web.ts` and only Paseo's allowlisted client modules. All contribution IDs match `/^[a-z][a-z0-9-]*$/`:
- `addSidebarHeaderItem("mesh")` + `addScreen("mesh")` — Rendered with `SidebarRow`, `FlatList` / `ScrollView` from `/client/ui`, `Icon` / `ProviderIcon` / `ProjectIcon`, `useToast`, and `Modal`. Displays peer topology (peer ID, online status, labels, advertised `mcp`/`a2a`/`acp`/`inference`/`egress` services), inbound/outbound mesh tasks, **Pair Native Host** button, and optional embedded `<AgentChat>` (guarded with `typeof AgentChat === "function"` and falling back to `navigation?.openAgent`).
- `addWorkspacePanel("mesh-tasks")` — Tasks delegated from or into the current workspace (read cached workspace/agent state via `useWorkspace`/`useAgent` selectors, never an RPC), with permission approval cards and Git branch/diff summaries.
- `addComposerPillItem("mesh-status")` — Renders `ComposerPill` (or `null` when idle) showing active remote mesh tasks; popover uses `/client/ui` `ScrollView` inside a bounded `flex: 1, minHeight: 0` container.
- `addSettingsScreen("mesh-settings")` — Uses `SettingsSection`, `SettingsCard`, `SettingsRow`, `SettingsSwitch`, `SettingsSelect`, `SettingsInput`, `SettingsAction`, `copyText`, and `useSettings(meshSettings)` (with optimistic `revision` saving and `loading`/`invalid` state handling) for notifications, advanced connection and recovery options, diagnostics and version information. Project grants belong to Project overview. Executor preferences belong to member profiles.
- `onNotificationOpen` — Routes notification taps to the originating agent or `mesh` screen (`navigation?.openAgent` / `openScreen`).

---

## 8. Future Orca Adapter Seam (`packages/orca-plugin`, M4 / v2+)

Orca's `manifestVersion: 2` (`execution: "trusted-worker"`) runs a Node worker process with `node:` builtins and provides Host API v1.10 (`orca.host.call(...)`). Mapping `HostRuntimeAdapter` to Orca:

| `HostRuntimeAdapter` Method | Orca Host API v1.10 Mapping | Known Gap / Trade-off |
| :--- | :--- | :--- |
| `listProjects` / `listWorkspaces` | `project.list` / `workspace.list` | Clean match |
| `createWorkspace` | `workspace.create` (creates branch + worktree + optional agent) | Clean match |
| `spawnAgent` | `agent.launch` / `agent.resume` | Clean match |
| `getAgentStatus` / `onLifecycleEvent` | `agents.list` + `agent.status.changed` event | Clean match |
| `sendPrompt` / `deliverWakeup` | `terminal.sendText` (or `orca orchestration send` CLI) | Host API v1.10 lacks structured Chat UI / orchestration dispatch methods; clean structured wakeups may require shelling out to `orca` CLI or waiting for Orca Host API v1.11+ |
| `getAgentActivity` | `terminal.read` (plain text, up to 2000 lines) | Terminal text rather than structured timeline JSON |
| Outbound MCP injection | `contributes.mcpServers` (`agentmesh-node mcp-stdio`) | Static manifest declaration; no `defineAgentTool` |
| Hybrid native pairing | Not exposed in Host API v1.10 | `supportsNativePairing: false` in Orca adapter initially |

Keeping these differences isolated behind `HostRuntimeAdapter` ensures Paseo and Orca nodes speak the **exact same A2A 1.0 and MCP wire protocol** on the mesh.

---

## 9. Failure Modes & Recovery Matrix

Every failure boundary is **fail-closed**; silent fallback to local execution or unauthenticated links is a bug.

| Failure Scenario | Detection | Required Behavior |
| :--- | :--- | :--- |
| Callback listener startup fails | Task store, token or port unavailable | Return `BRIDGE_UNAVAILABLE` from status and peer queries. Publish task handlers only after a successful bind. Reapply settings or reload after correcting the problem. |
| Delegation rejected | Workspace setup, readiness, token exchange or MCP handshake fails, or the host explicitly refuses creation | Mark the outbound record failed and stop polling. A host that refuses before creating an agent records failure and returns an MCP tool error with `structuredContent.code` set to `SPAWN_REJECTED`. Retrying the same idempotency key reuses the record and any created workspace. A lost reply after dispatch leaves the record eligible for reconciliation. |
| A2A polling interrupted | Node unavailable or gateway returns 502, 503 or 504 | Resume `GetTask` by remote ID on the shared reconciliation timer, including tasks awaiting input. Never repeat the original message or wake the caller again for an unchanged input request. |
| Discovery unavailable | Transport, credentials, probes, catalog or evidence validation failed | Clear peers and return actionable errors from mesh operations. Ordinary local Paseo sessions still open. |
| Mesh policy denies service call (`401`/`403`) | HTTP status from `/mesh/{peer}/...` | Return explicit policy-denied error naming `peerId` and `type://name`; do not retry blindly. |
| Callee receives request for non-allowlisted project/path | Inbound adapter check | Reject with `403` (`project_not_allowlisted`); never fall back to arbitrary `cwd`. |
| Caller laptop sleeps or disconnects during a 10-minute remote task | Callee callback push fails | Callee retries callback with exponential backoff and retains terminal task state in `MeshTaskStore`. On reconnect, caller's reconciliation loop polls `mesh_get_task_status` / A2A `GetTask` and delivers the missed wakeup idempotently (deduplicated by `lastSeq`). |
| Worker disappears with a checkpoint | Source status unknown | Reconcile the existing attempt. Require retirement or independent isolation and confirmed recovery before another writer. The checkpoint alone cannot authorize dispatch. |
| Coordinator becomes unreachable | No authoritative new decisions for the affected scope | Preserve existing claims. Under the current contract wait for that host. The [succession target](#44-continuity-across-machines) requires a separate proof of ownership. |
| Callee Paseo daemon restarts mid-task | Startup reconciliation | Callee marks interrupted agents accurately via `getAgentStatus()`, transitions affected tasks to `failed` (or resumes if still active), and notifies caller — never silently re-spawning a duplicate agent. |
| `agentmesh-node.yaml` out of sync with plugin loopback port/token | Startup + Doctor check | Doctor flags exact diff; loopback bridge refuses requests without matching bearer token. |
| Hybrid pairing returns a changed Paseo `serverId` for an existing `sourceKey` | `paseo.hosts` identity pin check | Refuse update automatically and alert the operator to verify identity before allowing `replaceIdentity`. |

---

## 10. Security Threat Model & Controls

1. **Loopback isolation:** The plugin's HTTP bridge binds strictly to `127.0.0.1` (never `0.0.0.0`) and requires a per-install high-entropy bearer token stored at `0600` (`target_auth_path`).
2. **Defense-in-depth authorization:** Access requires **both** `google/agentmesh` control-plane Datalog policy grants (and optional local node `attenuation` + `require_task_scope`) **and** plugin-level project/provider/pairing allowlists.
3. **No credential leakage in discovery:** Node labels and A2A Agent Cards expose only capability metadata and project slugs — never file paths containing usernames/secrets, API keys, or Paseo pairing offers.
4. **Prompt-injection containment on inbound tasks.** Require scoped policy before dispatch and deny unexpected tool requests. Unattended eligibility never authorizes unrestricted execution.
5. **Auditability:** Inbound spawns, permission decisions and pairing grants emit structured `console.info` events with `timestamp`, `callerPeerId`, `meshTaskId`, `projectId` and `outcome`. Pairing uses null task and project IDs. Do not log request bodies, credentials, permission content or offers.
6. **Task credentials:** For MCP operations carrying `meshTaskId` and outbound A2A exchanges, `TaskAccess` uses form-encoded `POST /oauth/token` to request a sealed Biscuit scoped to the target peer, service and MCP tool or A2A GET/POST methods. The client also pins the peer in the proxy route, accepts `expires_in` from 1 to 300 seconds and supplies the credential in `X-Mesh-Authentication`. Credentials stay in memory. Request revocation with `POST /oauth/revoke` when finishing, closing a stream or replacing a credential. Issuance failure aborts the operation without retrying under the node token. Later operations may mint fresh credentials. TTL limits each credential's use and does not terminate an already running remote agent.

### Peer-bound task credentials

On `9237b84`, the [pinned node schema](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/api/agentmesh.proto#L1133-L1174) has no per-task peer restriction. The [companion patch](../../patches/agentmesh-node-peer-binding.patch) extends the Go node with `TaskAuthorizationRule.target_peer_id` (field 5). This is a local extension. Stock nodes reject unknown token options or unknown fields in received task blocks. (At `44a2300`, Phase 1 Anchor stock-`v0.4.0` compatibility — pairing node-verified `X-Peer-Id` with Anchor-signed request/reply envelopes and lease tokens — is implemented and live-verified in [Step 1D](#step-1d-live-two-mac-chaos-evidence-2026-12-17) under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) and [§4.6](#46-three-plane-architecture--always-on-delivery-anchor-adr-0012-target); legacy `mcp://paseo` task delegation still requires the companion patch until migrated.)

The issuer validates the canonical libp2p ID and seals it into the task block. The client requires the same ID in the local exchange response before using the token. A missing or different ID triggers revocation and aborts the call. Each patched provider checks every bound block against its own libp2p identity, including MCP stream authorization. A missing identity or mismatched peer denies the request even when the service and operation match. Use compatible issuing and serving nodes for all delegated calls, including callbacks. Discovery requires no patch. The [two-Mac test](#two-mac-relay-validation) verified node-level caller forwarding separately from task attenuation.

Build from a clean, disposable checkout of the pinned upstream revision with Go and `protoc` available. Set `BRIDGE_ROOT` to the absolute path of this repository. The patch uses zero context and requires the exact revision below. It is required for task delegation.

```sh
set -eu
test "$(git rev-parse HEAD)" = 2cd63a2940231ab78ecb3b906af96bb149bce935
git apply --index --unidiff-zero --whitespace=error "$BRIDGE_ROOT/patches/agentmesh-node-peer-binding.patch"
GOBIN="$PWD/bin" go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.12
PATH="$PWD/bin:$PATH" protoc --go_out=. --go_opt=paths=source_relative api/agentmesh.proto
go test ./internal/node -run '^TestPeerBoundTaskExchange$'
go build -o ./bin/agentmesh-node ./cmd/agentmesh-node
```
