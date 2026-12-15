# Architecture & Technical Design — Agent Mesh Bridge (`agentmesh`)

- **Status:** Target architecture for M1–M4. The local discovery contract is accepted in [ADR-0004](../adr/0004-cross-platform-discovery.md).
- **Canonical PRD:** [docs/product/prd.md](../product/prd.md)
- **Key Decisions:** [ADR-0001](../adr/0001-reusable-mesh-core-and-adapter-boundary.md), [ADR-0002](../adr/0002-dual-protocol-a2a-and-mcp-over-agentmesh.md), [ADR-0003](../adr/0003-hybrid-paseo-host-pairing-over-tailscale-and-relay.md), [ADR-0004](../adr/0004-cross-platform-discovery.md)
- **Last Updated:** 2026-12-15

---

## 1. High-Level Topology

Each machine runs its local coding-agent IDE daemon (v1: **Paseo**) alongside a local `agentmesh-node` connected to a `google/agentmesh` control plane and router (`agentmesh-one`, or dedicated `agentmesh-control-plane` + `agentmesh-router`).

```mermaid
flowchart LR
  subgraph NodeA["Machine A - Laptop"]
    PaseoA["Paseo Daemon + Plugin"]
    BridgeA["Plugin Loopback Bridge\n127.0.0.1 MCP + A2A 1.0"]
    AMNodeA["agentmesh-node\nagentmesh.sock / :8080"]
    AgentA["Local Agent\nClaude / Codex / Gemini / Agy"]
    AgentA -->|"defineAgentTool / mcp-stdio / wrap"| AMNodeA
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
│   │   │   ├── pairing/           # Policy-gated hybrid pairing protocol schemas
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

**Strict dependency & Paseo packaging rules:**
- `packages/mesh-core` MUST NEVER import `@getpaseo/plugin`, React Native, or Orca APIs. Adapters depend inward on `packages/mesh-core`.
- Inside `packages/paseo-plugin/`, Paseo enforces hard runtime bundle isolation: `client/` compiles only into the app bundle (importing strictly host-provided modules: `@getpaseo/plugin`, `/client`, `/client/ui`, `@tanstack/react-query`, `react`, `react/jsx-runtime`, `react-native`, `zod`; no `node:*` or DOM lib outside `client/web.ts`), `server/` compiles only into the daemon bundle, `shared/` contains only Zod contracts and plain values, and **no code modules may live at the plugin root** outside `index.client.tsx` and `index.server.ts`.
- Because Paseo ignores monorepo workspace aliases outside the plugin folder on standalone Git (`git:owner/repo:packages/paseo-plugin`) or npm installs, release distributions MUST ship `@agentmesh/core` either as a locked production dependency (`npm-shrinkwrap.json` for npm; committed `package-lock.json` + manifest `"build": [["npm", "ci", "--omit=dev", "--ignore-scripts"]]` for Git) or bundled into `packages/paseo-plugin/server/`.

---

## 3. `google/agentmesh` Wire Integration

### 3.1 Local `agentmesh-node` Client (`AgentMeshClient`)

**Discovery contract ([ADR-0004](../adr/0004-cross-platform-discovery.md)).** `@agentmesh/core` owns transport selection. For a refresh to succeed, both probes must return HTTP 200, local identity must supply a peer ID, all four service catalogs must be read through their final page, and every distinct provider must have matching peer evidence. An omitted label map in a valid evidence response represents an empty map. Missing or mismatched evidence fails the whole refresh.

**Transport setup.** The [node API](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/node-api.md) restricts identity and peer evidence to owner-only Unix sockets or verified mTLS. On macOS/Linux the default is `<data-dir>/agentmesh.sock` (mode `0600`). On Windows or explicit `transport: "tcp"`, the client connects to `127.0.0.1` (default port `8080`) over mutual TLS. Both transports check each evidence peer ID against the discovered provider.

Configure the [node listener](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/gateway_server.go#L335-L349) with `--tls-cert` (server certificate with IP SAN `127.0.0.1`), `--tls-key` (server key), `--tls-ca` (CA trusted to issue client certificates) and `--api-token-path`. The bridge keeps #2's [mesh bearer header](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/sidecar.go#L488-L523) over TLS. Plain HTTP and tokenless TCP are unsupported.

The client reads four operator-provisioned files from `dataDir` on each TCP refresh. `mesh-ca.pem` authenticates the server. `mesh-client.pem` and `mesh-client-key.pem` hold the client certificate chain and matching private key. `api-token` supplies `X-Mesh-Authentication: Bearer <api-token>`. Require current-user ownership, Unix mode `0600` for the key and token, and no group or other writes for certificates. On Windows, all four files require owner-only ACLs checked via PowerShell. Missing or rejected credentials clear readiness.

`start()` refreshes immediately and every minute. Concurrent refreshes share one request sequence. Each refresh has a one-minute deadline. A full page without new services fails the refresh. Evidence reads run in bounded batches and stop on failure or disposal. Readers see the previous complete snapshot until the refresh succeeds or fails. `snapshot({ type, labels })` reads memory only, matching all requested labels and returning only matching services. Neither credentials nor raw HTTP responses are cached.

| Core snapshot | Paseo behavior in #4 |
| --- | --- |
| `ready: false`, `error: null`, no peers | `mesh.status` reports startup. Show discovery in progress. Peer queries report that discovery is pending. |
| `ready: true`, `localPeerId`, `peers` | `mesh.peers` and `mesh_discover_peers` return the same filtered data. Each peer carries `peerId`, `labels` and services with `type` and `name`. Zero matches is a successful result. |
| `ready: false`, structured error, no peers | Clear prior results. Surface the error code, safe message and HTTP status when present. Never substitute an empty success or run a mesh request locally. |

The server owns a single polling client and stops it on disposal. `agent.open.before` and `mesh.status` call `client.status()` to read cached readiness and identity without copying the peer list. Local sessions can open in all three states. Only a complete successful refresh restores readiness.

**Paseo discovery (#4).** The server resolves `AGENTMESH_DATA_DIR` or the [node's default user configuration directory](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/store.go). The server maps initial startup to the wire error code `STARTING`. `mesh.status` takes an empty object and returns readiness plus the local peer ID or a safe error. `mesh.peers` and `mesh_discover_peers` accept optional `type` and `labels` and include a peer list. The tool sets `isError` when discovery is unavailable. The Mesh screen queries the daemon cache by host ID. Only the core performs network discovery.

**Setup and recovery (#6).** Doctor uses the same core checks and identifies the failing step, including credential access, certificate trust or expiry, bearer rejection, readiness and peer evidence. Show file names and remediation without exposing file contents. After an operator rotates credentials, the next refresh reads the replacement files. Keep the plugin bridge's inbound `bridge.token` separate from the node's `api-token`.

Verified `agentmesh-node` HTTP endpoints used by `@agentmesh/core`:

| Operation | Route | Auth / Notes |
| :--- | :--- | :--- |
| Liveness & readiness | `GET /healthz`, `GET /readyz` | Require HTTP 200 on both before reading identity or services |
| Local identity | `GET /mesh/identity` | Retain only `peer_id` from the evidence response |
| Peer & service discovery | `GET /mesh/service/discover?type={type}&limit={limit}&offset={offset}` | Group `peer_id` and `srv_name` rows by provider for `mcp`, `a2a`, `acp` and `inference` |
| Attested peer labels | `GET /mesh/peer/{peer-id}/evidence` | Read `labels` from verified peer evidence |
| Call remote MCP service | `POST /mesh/{peer-id}/mcp/{name}` | Streamable HTTP JSON-RPC; mesh token in `X-Mesh-Authentication` (`Authorization` reserved for target backend) |
| Call remote A2A 1.0 service | `ANY /mesh/{peer-id}/a2a/{name}/{path}` | Fetches rewritten `/.well-known/agent-card.json` and calls A2A endpoints |
| Task-scoped Biscuit (M3) | `POST /oauth/token`, `POST /oauth/revoke` | Mints/revokes short-lived task-attenuated Biscuits for delegated runs |
| Gateway status (UI) | `GET /gateway/session-status` | Surfaces active trust-zone mode (`public`/`mesh`/`both`/`offline`) when wrapped |

### 3.2 Static Service Publication (`agentmesh-node.yaml`)

Because `google/agentmesh` forbids runtime service registration by security design, each Paseo node runs a single local plugin HTTP server bound strictly to `127.0.0.1:<port>` (default `127.0.0.1:6780`) with a randomly generated per-install secret saved with mode `0600` at `<paseo-home>/plugins/agentmesh/bridge.token`.

The node's `agentmesh-node.yaml` exposes two static services pointing at that loopback bridge:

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
    name: paseo
    description: "Paseo A2A 1.0 coding-agent endpoint"
    target_url: "http://127.0.0.1:6780/a2a"
    target_auth_path: "/home/user/.paseo/plugins/agentmesh/bridge.token"
```

> **M0 Verification Item:** Confirm during M0 whether `agentmesh-node` forwards caller identity headers (peer ID, OIDC subject, roles, labels) to `target_url` backends, and whether `target_auth_path` applies to `type: a2a` identically to `type: mcp` / `inference`. If `a2a` does not inject `target_auth_path`, protect `/a2a` via loopback-only binding + optional shared mesh policy / local socket proxy and update this section before M1 implementation.

### 3.3 Read-only MCP inspection (#5)

The plugin serves [stateless Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) at `POST /mcp` on IPv4 loopback. The bridge creates a persistent 32-byte random secret encoded as hex at `$PASEO_HOME/plugins/agentmesh/bridge.token` (default home `~/.paseo`). The [node reads the raw file](https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/backend_target.go) and supplies `Authorization: Bearer <token>`. The bridge checks the token before dispatch, including probes. Missing or incorrect credentials return 401. Unsafe files prevent binding. Windows requires an owner-only ACL. Logs use fixed diagnostics and omit SDK payloads and credentials.

Host settings `mesh` v1 default to `nodeTransport: "auto"` (platform default), `nodeDataDir: null` (use the node directory from §3.1), `nodePort: 8080` (TCP), `bridgePort: 6780`, `paseoPort: null` (resolve the local listener using the CLI) and `allowedProjectIds: []`. Supply an absolute path to override the node directory. Settings changes retire the previous listener and refresh discovery. Invalid settings close the listener and surface `INVALID_SETTINGS`. Changing the bridge port also requires updating the node's static target.

The server supports initialization, notifications, ping and tool listing without opening a Paseo client. Inspection requires a ready discovery snapshot. Host or node unavailability returns 503. The plugin always connects its owned client to `127.0.0.1`, even when the CLI reports a wildcard listener. The first callback supplies the shared host API for subsequent calls. Cleanup closes only the owned client.

- `mesh_node_info({})` returns the peer ID, adapter runtime and version, available provider and profile IDs, pairing support and allowed projects. Discover verified labels through peer evidence.
- `mesh_list_projects({})` returns allowed project IDs and names.
- `mesh_list_workspaces({ projectId })` requires one allowed ID. Results include workspace ID, project ID, name and optional branch. The bridge filters host results independently and omits paths, remotes and raw config.

Path arguments and out-of-scope projects return 403. The parser treats `X-Peer-Id` as an optional, untrusted hint pending #3. Malformed hints are rejected. No header or argument grants project access. Execution and callbacks remain outside #5.

---

## 4. Core Interface Contracts (`@agentmesh/core`)

### 4.1 `HostRuntimeAdapter`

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

Both caller and callee persist task records (SQLite WAL or atomic JSONL under `<plugin-data-dir>/tasks.db`) so reloads and daemon restarts never drop active work:

```ts
export interface MeshTaskRecord {
  meshTaskId: string;               // UUID generated by caller (or callee for external A2A)
  direction: "outbound" | "inbound";
  protocol: "mcp" | "a2a";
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
  artifacts?: MeshTaskArtifact[];   // git branch/SHA, diff summary, text output
  createdAt: string;
  updatedAt: string;
}
```

---

## 5. Dual-Protocol Design (A2A 1.0 + MCP)

### 5.1 Inbound & Outbound A2A 1.0 (`a2a://paseo`)

`google/agentmesh` fetches `/.well-known/agent-card.json` from `target_url` and rewrites interface URLs to `/mesh/<peer-id>/a2a/<name>/...`. The bridge serves an A2A 1.0–compliant server with:

- **Agent Card (`GET /a2a/.well-known/agent-card.json`):**
  - Advertises A2A 1.0 format, node identity/label summary, capabilities (`streaming: true`, `pushNotifications: false` in M1 / optional in M3), and skills derived from allowlisted projects (e.g., `code-task`, `code-review`, `run-checks`) without exposing local filesystem paths or secrets.
- **Task State Mapping:**

| Paseo / Host Agent State | A2A 1.0 Task State | Notes |
| :--- | :--- | :--- |
| Spawn queued / worktree creating | `submitted` | Immediate response; never blocks |
| Agent turn running | `working` | Streams progress/status updates via SSE (M3) |
| Pending permission or agent question | `input-required` | Includes structured permission metadata; caller can approve/deny or answer |
| Turn settled (`succeeded`) | `completed` | Includes summary + Git branch/SHA/diff artifacts |
| Turn failed or process crashed | `failed` | Includes sanitized error diagnostics |
| Canceled by caller or operator | `canceled` | Triggers `cancelAgent()` on callee |

- **Outbound A2A 1.0 client:** Allows local Paseo agents to invoke *any* `type: a2a` service on the mesh (another Paseo daemon, an `a2a-serve` ops expert, or a future Orca node) through the same async delegation + wakeup loop.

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
  PluginA->>Mesh: POST /mesh/peerB/mcp/paseo (mesh_spawn_agent + callerPeerId + meshTaskId)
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

**Identity pinning invariant:** Subsequent pairing refreshes MUST NOT pass `replaceIdentity: true` automatically; if Peer B's Paseo `serverId` changed unexpectedly, surface a security warning requiring explicit operator confirmation.

---

## 7. Paseo Plugin Wiring Details (`packages/paseo-plugin`)

Verified against Paseo `0.21.3` (`@getpaseo/plugin@0.21.3`, `@getpaseo/client@0.21.3`).

### 7.1 Server Entry (`index.server.ts`)
- **Startup & `PaseoApi` lifecycle:**
  - Load non-secret host-scoped settings via `server.registerSettings(meshSettings)` (`scope: "host"`, `version: 1`, complete defaults on `{}`). Keep `bridge.token` strictly in a `0600` daemon-local file outside `defineSettings` (Paseo settings are plain host JSON, not a secret vault).
  - Resolve and cache the absolute path of `agentmesh-node` (explicit setting override or startup `PATH` lookup) and `paseo` CLI binary path.
  - Initialize `AgentMeshClient` + `MeshTaskStore`, start the loopback bridge HTTP server (`127.0.0.1:<port>` with bearer token validation), and start the low-frequency background peer-cache refresh & task reconciliation loop.
  - **Headless cold-start `PaseoApi` strategy:** Because `PluginServerContext` in Paseo `0.21.3` does not expose `server.paseo` at `contribute(server)` startup (`paseo` is supplied inside hooks, RPCs, subscriptions, and agent tools), `PaseoRuntimeAdapter` captures the subprocess's shared `PaseoApi` on the first callback and lazily connects a dedicated `@getpaseo/client` instance to the local daemon (resolved via `paseo daemon status --json` or configured loopback endpoint) if an inbound mesh HTTP request arrives before any Paseo callback fires. Both the bridge server and any lazy client are disposed in the async cleanup function returned by `contribute(server)`.
- **Hook — `agent.open.before` (waiting, 30 s hard ceiling, `< 250 ms` p95 target):**
  - Read cached `agentmesh-node` readiness and cached provider `launchWrap` flags (never block session open on network discovery or `paseo.providers.snapshot()`).
  - Never `await` writes to the opening agent (`setMetadata`, `setLabels`, etc.) inside `agent.open.before` (would deadlock until the 30 s hook timeout).
  - **Optional `wrap` (applies to `interactive` and `history` opens):** If `enableGatewayWrap` is enabled (globally or via `request.metadata["agentmesh.wrap"] === true`), verify the resolved `agentmesh-node` path is an **absolute path** on the daemon host, verify the provider's cached snapshot reports `launchWrap: true`, and verify no conflicting `request.wrap` is already set before returning `wrap: [absAgentMeshNodePath, "wrap", "--"]`. Never return a bare binary name or set `wrap` on a provider with `launchWrap !== true` (both fail the open). Document `paseo plugin require <id>` for operators needing fail-closed wrap enforcement across crashes.
  - **Interactive-only injections:** Skip tools, MCP servers, and system prompts when `request.purpose === "history"` or `request.background` (when opted out):
    - If `request.capabilities.tools`: attach `defineAgentTool` tools (`mesh_discover_peers`, `mesh_spawn_task`, `mesh_send_task`, `mesh_task_status`, `mesh_cancel_task`, `mesh_call_a2a`), respecting `request.capabilities.disabledTools` and Paseo's `/^[a-z][a-z0-9_]*$/` (`<= 64` chars) naming rule.
    - If `request.capabilities.mcpServers` and `exposeRawMeshMcp` is enabled: inject `agentmesh: { type: "stdio", command: absAgentMeshNodePath, args: ["mcp-stdio"] }` (only when no name collision exists; returning `mcpServers` when `!request.capabilities.mcpServers` fails the open).
    - If `request.capabilities.appendSystemPrompt`: append concise mesh routing guidance (current peer ID, trust-zone mode, label-based peer selection).
- **Observation hooks (non-waiting):**
  - `agent.turn.after`: Ignore deprecated `event.timeline` (`[]`); fetch the settled turn via `paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`, filter entries where `entry.turnId === event.turnId`, extract final assistant summary + Git status, and emit completion into `@agentmesh/core`.
  - `agent.permission.before` / `agent.permission.after`: Forward pending permissions across all five Paseo kinds (`tool`, `plan`, `question`, `mode`, `other`), leveraging Paseo's ~20 s parent-notification grace period; resolve via `paseo.agents.ref(agentId).respondToPermission({ requestId, response })`.
  - `agent.close.after` / `agent.archive.after`: Reconcile unexpected termination and notify callers.
- **Agent cancellation (`cancelAgent`):** Because `PaseoAgentHandle` in `@getpaseo/client@0.21.3` does not expose `cancel()`, `PaseoRuntimeAdapter.cancelAgent` runs `execCommand(absPaseoPath, ["agent", "stop", agentId, ...])` to interrupt a running turn cleanly without deleting history/worktrees (and calls `paseo.agents.ref(agentId).archive()` only when `archive: true` is requested), failing closed on error.
- **Wakeups & notifications:** Always wake calling agents with `paseo.agents.ref(callerAgentId).send(summary, { activeTurnBehavior: "queue" })` (non-agent callers default to `"interrupt"`). Handle all four `server.notifications.send(...)` outcomes (`sent`, `suppressed` with `reason: "focused"`, `deduplicated`, `rate_limited`) and stay within 1,024 UTF-8 bytes each for `open` and `data`.
- **RPC & Subscriptions (`defineRpc` / `defineSubscription`):** Share one namespace (`mesh.status`, `mesh.peers`, `mesh.tasks`, `mesh.pairNativeHost`, `mesh.unpairNativeHost`, `mesh.doctor`, `mesh.generateNodeConfig`, and subscription `mesh.events`). Async subscription handlers MUST return a cleanup function (returning `undefined` closes immediately) and fan out from a single shared internal event bus rather than creating per-subscriber pollers.

### 7.2 Client Entry (`index.client.tsx`)
All components use React Native primitives + Paseo UI kit (`@getpaseo/plugin/client/ui`) + theme tokens (`theme.colors.*`, `theme.fontSize?.<token> ?? <fallback>`, `layout.compact`) with zero DOM globals outside `client/web.ts` and only Paseo's allowlisted client modules. All contribution IDs match `/^[a-z][a-z0-9-]*$/`:
- `addSidebarHeaderItem("mesh")` + `addScreen("mesh")` — Rendered with `SidebarRow`, `FlatList` / `ScrollView` from `/client/ui`, `Icon` / `ProviderIcon` / `ProjectIcon`, `useToast`, and `Modal`. Displays peer topology (peer ID, online status, labels, advertised `mcp`/`a2a`/`acp`/`inference` services), inbound/outbound mesh tasks, trust-zone badge, **Pair Native Host** button, and optional embedded `<AgentChat>` (guarded with `typeof AgentChat === "function"` and falling back to `navigation?.openAgent`).
- `addWorkspacePanel("mesh-tasks")` — Tasks delegated from or into the current workspace (read cached workspace/agent state via `useWorkspace`/`useAgent` selectors, never an RPC), with permission approval cards and Git branch/diff summaries.
- `addComposerPillItem("mesh-status")` — Renders `ComposerPill` (or `null` when idle) showing active remote mesh tasks or gateway trust-zone mode; popover uses `/client/ui` `ScrollView` inside a bounded `flex: 1, minHeight: 0` container.
- `addComposerItem("mesh-wrap-toggle")` — Renders `Toggle` from `/client/ui` setting `composer.setMetadata({ "agentmesh.wrap": value ? true : null })` (idempotent effects safe for double-mount in the mobile overflow sheet).
- `addSettingsScreen("mesh-settings")` — Uses `SettingsSection`, `SettingsCard`, `SettingsRow`, `SettingsSwitch`, `SettingsSelect`, `SettingsInput`, `SettingsAction`, `copyText`, and `useSettings(meshSettings)` (with optimistic `revision` saving and `loading`/`invalid` state handling) for endpoint config, allowlisted projects, inbound default provider/model, hybrid pairing policy, `agentmesh-node.yaml` copy/export, and Doctor diagnostics.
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
| Discovery unavailable | Transport, credentials, probes, catalog or evidence validation failed | Clear peers and return actionable errors from mesh operations. Ordinary local Paseo sessions still open. |
| Mesh policy denies service call (`401`/`403`) | HTTP status from `/mesh/{peer}/...` | Return explicit policy-denied error naming `peerId` and `type://name`; do not retry blindly. |
| Callee receives request for non-allowlisted project/path | Inbound adapter check | Reject with `403` (`project_not_allowlisted`); never fall back to arbitrary `cwd`. |
| Caller laptop sleeps or disconnects during a 10-minute remote task | Callee callback push fails | Callee retries callback with exponential backoff and retains terminal task state in `MeshTaskStore`. On reconnect, caller's reconciliation loop polls `mesh_get_task_status` / A2A `tasks/get` and delivers the missed wakeup idempotently (deduplicated by `lastSeq`). |
| Callee Paseo daemon restarts mid-task | Startup reconciliation | Callee marks interrupted agents accurately via `getAgentStatus()`, transitions affected tasks to `failed` (or resumes if still active), and notifies caller — never silently re-spawning a duplicate agent. |
| `agentmesh-node.yaml` out of sync with plugin loopback port/token | Startup + Doctor check | Doctor flags exact diff; loopback bridge refuses requests without matching bearer token. |
| Hybrid pairing returns a changed Paseo `serverId` for an existing `sourceKey` | `paseo.hosts` identity pin check | Refuse update automatically and alert the operator to verify identity before allowing `replaceIdentity`. |

---

## 10. Security Threat Model & Controls

1. **Loopback isolation:** The plugin's HTTP bridge binds strictly to `127.0.0.1` (never `0.0.0.0`) and requires a per-install high-entropy bearer token stored at `0600` (`target_auth_path`).
2. **Defense-in-depth authorization:** Access requires **both** `google/agentmesh` control-plane Datalog policy grants (and optional local node `attenuation` + `require_task_scope`) **and** plugin-level project/provider/pairing allowlists.
3. **No credential leakage in discovery:** Node labels and A2A Agent Cards expose only capability metadata and project slugs — never file paths containing usernames/secrets, API keys, or Paseo pairing offers.
4. **Prompt-injection containment on inbound tasks:** Inbound mesh tasks run with explicit `toolPolicy` or human approval by default; operators must opt in explicitly before allowing unattended `full-access` execution from remote peers.
5. **Auditability:** Every inbound task spawn, permission decision, and hybrid pairing grant writes a redacted structured audit log entry (`timestamp`, `callerPeerId`, `meshTaskId`, `projectId`, `outcome`).
