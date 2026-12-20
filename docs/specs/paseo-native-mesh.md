# Paseo-Native Mesh and Agent Teams Specification

Governs [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md). Defines the concrete data contracts, RPCs, discovery and merge semantics, Git-fingerprint repository registry, global Member Library, project team file, read-only Planner auto-tailoring, multi-host delegation, cross-node sync, fail-closed error matrix, and acceptance criteria (`PN-01`–`PN-04`).

| Spec | Phase | Status at `e814b7c` | Evidence Boundary |
| :--- | :--- | :--- | :--- |
| `PN-01` | Phase 1 | **Implemented locally at `e814b7c`** | Local Seam 1 (`@core`) and Seam 2 (`@paseo`) verified; `@live` multi-machine pending |
| `PN-02` | Phase 2 | **Approved target** | Not yet implemented or live-verified |
| `PN-03` | Phase 3 | **Approved target** | Not yet implemented or live-verified |
| `PN-04` | Cross-cutting | **Approved target** | Not yet implemented or live-verified |

---

## 1. Non-Negotiable Product Boundaries & Paseo 0.21.3 SDK Reality

### 1.1 Product & Security Boundaries

Agent Mesh reuses Paseo's own authenticated connection and trust for the owner's machines:

- **NO** extra owner-identity verification layer on top of Paseo.
- **NO** manual pairing ceremony between the owner's own Paseo-connected machines.
- **NO** extra trust tiers duplicating Paseo host authentication.

Retain **only** two security boundaries across Phases 1–3:

1. **AI-worker isolation:** agent sessions never receive admin keys, sync keys, daemon passwords, or relay keys.
2. **Explicit per-repository node authorization:** only nodes listed in a repository's explicit `authorizedNodes` allowlist may access, clone, or execute tasks for that repository.

### 1.2 No Hub, No `etcd`

- No mandatory `google/agentmesh` Hub or Router startup gate (retires blocking Hub startup from [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)).
- No `etcd` consensus cluster or managed-etcd voter quorum (supersedes [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) and `spec/managed-raft` `ADR-0015`).

### 1.3 Honest Paseo `0.21.3` SDK Boundaries

All specifications in this document operate strictly within installed Paseo `0.21.3` capabilities:

1. **No credential export for `paseo.hosts.add()`:** plugins cannot export daemon passwords or relay keys to automatically call `paseo.hosts.add()`. App-only hosts aggregate only while the Paseo App is open. Headless, phone-off cross-host execution requires one-time linking in Paseo Connected Hosts.
2. **No `invokePluginRpc` on public `PaseoApi`:** cross-host operations must use native `PaseoApi` surfaces (`hosts.list()`, `hosts.client(serverId)`, `providers`, `projects`, `workspaces`, `agents`) rather than calling remote plugin RPCs directly.

---

## 2. PN-01 — Paseo-Native Node Discovery & Connection (Phase 1 — Implemented locally at e814b7c)

### 2.1 Implementation File Map

| Layer | File | Responsibility |
| :--- | :--- | :--- |
| Core | [`packages/mesh-core/src/delivery/paseo-nodes.ts`](../../packages/mesh-core/src/delivery/paseo-nodes.ts) | `paseoNodeStatusSchema`, `paseoNodeLinkKindSchema`, `paseoNodeCapabilitiesSchema`, `paseoNodeEntrySchema`, `sanitizePaseoHostName`, `mergePaseoNodes` |
| Shared RPC | [`packages/paseo-plugin/shared/paseo-nodes.ts`](../../packages/paseo-plugin/shared/paseo-nodes.ts) | `paseoProviderCapabilitySchema`, `paseoNodesRpc` (`mesh.paseo-nodes`), `sanitizeClientPaseoHostName`, `mergeClientPaseoNodes` |
| Server handler | [`packages/paseo-plugin/server/paseo-nodes.ts`](../../packages/paseo-plugin/server/paseo-nodes.ts) | `registerPaseoNodes`, `paseo.hosts.list()`, bounded `5_000 ms` capability probing, mandatory `remote.dispose()` |
| Server wiring | [`packages/paseo-plugin/index.server.ts`](../../packages/paseo-plugin/index.server.ts) | Calls `registerPaseoNodes(server)` unconditionally without waiting for Hub discovery |
| Client registry | [`packages/paseo-plugin/client/app-nodes.ts`](../../packages/paseo-plugin/client/app-nodes.ts) | Process-local App multi-host store keyed by `Symbol.for("agentmesh.paseo.appNodes.v1")` |
| Client UI | [`packages/paseo-plugin/client/paseo-nodes.tsx`](../../packages/paseo-plugin/client/paseo-nodes.tsx) | `PaseoNodesView` responsive React Native component |
| Screen wiring | [`packages/paseo-plugin/client/mesh-screen.tsx`](../../packages/paseo-plugin/client/mesh-screen.tsx) | Renders `PaseoNodesView` on `Machines` and keeps `Teams` active when Hub discovery is unavailable |

### 2.2 Data Contract

All objects use `z.strictObject` so unexpected fields (such as credentials, URLs, or relay keys) fail schema validation.

**Enumerations:**

- `PaseoNodeStatus`: `"online" | "offline" | "connecting" | "disabled" | "error"`
- `PaseoNodeLinkKind`: `"self" | "daemon-linked" | "app-only"`

**`PaseoProviderCapability`:**

| Field | Type / Constraint | Notes |
| :--- | :--- | :--- |
| `id` | `string` matching `/^[\w.-]{1,64}$/` | Provider identifier |
| `ready` | `boolean` | `snapshot()` requires `enabled === true && status === "ready"`; fallback uses `available === true` |
| `models` | `string[]` (max `128`), each `/^[\w.:/-]{1,128}$/` | Deduplicated; entries with `isSelectable === false` excluded |
| `modes` | `string[]` (max `32`), each `/^[\w.-]{1,64}$/` | Deduplicated mode IDs |
| `defaultModel?` | `string` matching `/^[\w.:/-]{1,128}$/` | First selectable model with `isDefault === true` |

**`PaseoNodeCapabilities`:**

| Field | Type / Constraint | Notes |
| :--- | :--- | :--- |
| `os?` | `string` matching `/^[\w.-]{1,64}$/` | Populated on `self` via `node:os` `platform()` |
| `arch?` | `string` matching `/^[\w.-]{1,64}$/` | Populated on `self` via `node:os` `arch()` |
| `providers` | `PaseoProviderCapability[]` (max `64`) | Empty when unavailable or errored |
| `projectCount` | integer `0..10_000` | Count from `api.projects.list()`; `0` on read failure |
| `observedAt` | non-negative integer | Unix epoch milliseconds when probed |
| `error?` | `string` (`1..240` chars) | Redacted `"Capabilities unavailable"` on probe timeout or error |

**`PaseoNodeEntry`:**

| Field | Type / Constraint | Notes |
| :--- | :--- | :--- |
| `serverId` | `string` matching `/^[\w-][\w.-]{0,127}$/` or `null` | Canonical host identity for deduplication |
| `registrationId?` | `string` (`1..128` chars) | Used only to deduplicate repeated observations when `serverId === null` |
| `hostId?` | `string` (`1..128` chars) | Paseo App host handle enriched from `app-only` registrations |
| `name` | `string` (`1..80` chars) | Sanitized display label |
| `status` | `PaseoNodeStatus` | Always `"online"` for `self` |
| `enabled` | `boolean` | Always `true` for `self` |
| `linkKind` | `PaseoNodeLinkKind` | `"self"`, `"daemon-linked"`, or `"app-only"` |
| `capabilities?` | `PaseoNodeCapabilities` | Probed only for `self` and enabled `online` remote hosts with non-null `serverId !== selfServerId` |

### 2.3 RPC Contract (`mesh.paseo-nodes`)

| Field | Schema | Notes |
| :--- | :--- | :--- |
| RPC name | `"mesh.paseo-nodes"` | Defined via `defineRpc` in `shared/paseo-nodes.ts` |
| Input | `z.strictObject({ includeCapabilities: z.boolean().default(true) })` | Defaults to probing capabilities |
| Output.observedAt | non-negative integer | Timestamp when snapshot completed |
| Output.total? | non-negative integer | Uncapped count of `directory.hosts` before the `128`-host slice |
| Output.self | `PaseoNodeEntry` | Identical to `nodes[0]` (`linkKind: "self"`) |
| Output.nodes | `PaseoNodeEntry[]` (max `129`) | `[self, ...peers]` capped at `self` plus `paseoHostLimit` (`128`) daemon hosts |

Example request and response:

```json
// Input
{ "includeCapabilities": true }

// Output
{
  "observedAt": 1766215200000,
  "total": 2,
  "self": {
    "serverId": "srv_macbook",
    "hostId": "app-macbook",
    "name": "Studio MacBook",
    "status": "online",
    "enabled": true,
    "linkKind": "self",
    "capabilities": {
      "os": "darwin",
      "arch": "arm64",
      "providers": [
        { "id": "codex", "ready": true, "models": ["gpt-5.2-codex"], "modes": ["auto", "review"], "defaultModel": "gpt-5.2-codex" }
      ],
      "projectCount": 4,
      "observedAt": 1766215200000
    }
  },
  "nodes": [
    {
      "serverId": "srv_macbook",
      "hostId": "app-macbook",
      "name": "Studio MacBook",
      "status": "online",
      "enabled": true,
      "linkKind": "self",
      "capabilities": {
        "os": "darwin",
        "arch": "arm64",
        "providers": [
          { "id": "codex", "ready": true, "models": ["gpt-5.2-codex"], "modes": ["auto", "review"], "defaultModel": "gpt-5.2-codex" }
        ],
        "projectCount": 4,
        "observedAt": 1766215200000
      }
    },
    {
      "serverId": "srv_linux",
      "registrationId": "hst_linux_01",
      "name": "Build Box",
      "status": "online",
      "enabled": true,
      "linkKind": "daemon-linked",
      "capabilities": {
        "providers": [
          { "id": "claude", "ready": true, "models": ["claude-sonnet-4-5"], "modes": ["plan", "edit"], "defaultModel": "claude-sonnet-4-5" }
        ],
        "projectCount": 3,
        "observedAt": 1766215199800
      }
    }
  ]
}
```

### 2.4 App Multi-Host Registry (`client/app-nodes.ts`)

- Stored on `globalThis[Symbol.for("agentmesh.paseo.appNodes.v1")]` so separately mounted host views inside the same Paseo App process share observations.
- Completely independent of `localPeerId` and `agentmesh-node`.
- Stores only deep-cloned, sanitized `PaseoNodeEntry` snapshots tagged `linkKind: "app-only"` — never URLs, daemon passwords, or relay keys.
- `registerAppNode(hostId, entry)` returns an identity-checked disposer that deletes the entry only if it is still the active record for `hostId`.
- `useAppNodes()` subscribes via React `useSyncExternalStore` so opening, closing, or unmounting a second host view updates `PaseoNodesView` immediately.

### 2.5 Deterministic Merge-by-`serverId` Rules

Both `mergePaseoNodes` (core) and `mergeClientPaseoNodes` (client) implement identical, input-order-independent merge semantics:

1. **`self` pinning:** `self` is always returned at index `0` with `linkKind: "self"`, `status: "online"`, and `enabled: true`.
2. **Primary key:** non-null `serverId` merges strictly by `serverId`. Hosts are **never** collapsed by display `name`.
3. **Unresolved registrations:** entries with `serverId === null` deduplicate **only** by `registrationId`. A `null` `serverId` without `registrationId` never coalesces and never matches `self`.
4. **Source precedence:** `daemon-linked` entries ingest before `app-only` entries. Daemon records own `linkKind`, `registrationId`, and non-empty `name`; `app-only` records may fill an empty `name`, supply/update `hostId`, raise `status`, logically OR `enabled`, and supply a fresher/richer capability snapshot.
5. **Status priority:** `online (4) > connecting (3) > offline (2) > error (1) > disabled (0)`.
6. **Capability snapshot selection (`preferSnapshot`):** any snapshot with `providers.length > 0` beats any snapshot with `providers.length === 0`. When both are non-empty or both are empty, higher `observedAt` wins; ties break by higher `providers.length`.
7. **Sort order after `self`:** status priority descending → `daemon-linked` before `app-only` → `name.localeCompare` → `(serverId ?? registrationId ?? "").localeCompare`.

### 2.6 Strict Schema & Name Sanitization

- `paseoNodeEntrySchema` and `paseoNodeCapabilitiesSchema` use `z.strictObject` and reject keys such as `password`, `url`, `connection`, and `relayKey`.
- `sanitizePaseoHostName` / `sanitizeClientPaseoHostName`:
  - Return the fallback for `null`, `undefined`, empty/whitespace strings, or any string containing Unicode control characters (`/\p{Cc}/u`).
  - Trim leading/trailing whitespace, enforce `length <= 80`, and accept only `/^[\p{L}\p{M}\p{N} _()·-]+$/u`.
  - Preserve Unicode letters, combining marks, digits, spaces, parentheses, underscore, hyphen, and middle dot `·`.
  - Reject URLs (`https://`, `ws://`, `ssh://`), `@`, `.`, `:`, `/`, credentials, tabs, newlines, and NUL/DEL bytes.
  - Fallbacks: `"This Paseo host"` (server `self`), `"Paseo host <first 6 chars>"` (daemon peer), `"Paseo host"` (App registry), `"Selected Paseo daemon"` (UI source caption).
- Provider probing prefers `api.providers.snapshot()` and falls back to `listAvailable()` plus `listModels()`/`listModes()` when `snapshot()` is absent or throws.

### 2.7 Freshness, Bounding & Failure Behavior

- **Polling:** `PaseoNodesView` polls `mesh.paseo-nodes` every `10_000 ms` with `retry: false` and `gcTime: 0`.
- **Fail-closed refresh:** when `query.isError || query.isPaused`, all prior host rows are hidden immediately and replaced with `"Paseo host status unknown. Refresh to check again."`.
- **Directory error redaction:** if `paseo.hosts.list()` fails, the handler throws `"Paseo host directory unavailable."` without exposing underlying transport strings or URLs.
- **Bounded remote probe:** `inspectRemoteHost` runs only when `includeCapabilities && enabled && status === "online" && serverId !== null && serverId !== selfServerId`. Both `paseo.hosts.client(serverId)` and capability reads run under a `5_000 ms` timeout (`CAPABILITY_TIMEOUT_MS`) with `.unref?.()` timers.
- **Mandatory disposal:** `remote.dispose()` runs on success and thrown errors inside `finally`, and via the `onLate` callback if `paseo.hosts.client(serverId)` resolves after timeout.
- **Isolated probe failure:** a timed-out or failing remote probe returns `{ providers: [], projectCount: 0, observedAt, error: "Capabilities unavailable" }` without failing sibling hosts.
- **Display cap disclosure:** `allHosts` is sliced to `paseoHostLimit` (`128`), making `nodes.length <= 129`. Whenever `total > 128`, the UI discloses: `"Showing the first 128 of <total> saved hosts."`.

### 2.8 Responsive Read-Only UI Rules

- Uses React Native primitives and Paseo theme tokens only (portable across Desktop, Web, iOS, and Android).
- **Compact layout (`layout.compact`):** single-column vertical stack (`padding: 12`).
- **Wide layout:** wrapping multi-column card grid (`flexBasis: 280`, `flexGrow: 1`, `padding: 14`).
- **Labels:** status pills (`Online`, `Unreachable`, `Connecting`, `Disabled`, `Connection error`), link pills (`This machine`, `Daemon linked`, `App connected`), and App-only guidance text: `"Connected via Paseo App. Link in Paseo Connected Hosts for phone-off handoff."`.
- **Non-blocking integration:** `client/mesh-screen.tsx` mounts `PaseoNodesView` at the top of `Machines` regardless of legacy Hub status. On `Teams`, Hub unavailability displays `"Discovery unavailable · Paseo nodes remain active."` without blocking teams or flipping them stale.

---

## 3. PN-02 — Git-Fingerprint Repository Registry, Node Authorization, Auto-Clone & Node × Directory Matrix (Phase 2 — Target)

### 3.1 Canonical Identity & Data Schema

- **Git repositories (`kind: "git"`):** canonical `repoId` is the normalized `remote.origin.url` formatted as lowercase `host/owner/repo`. SSH SCP-like (`git@github.com:org/app.git`), `ssh://git@github.com/org/app.git`, and `https://github.com/org/app.git` normalize to the same `repoId` (`github.com/org/app`). Strip `.git`; reject embedded credentials, `file://`, `ext::`, `..`, and single-letter Windows drive paths. This reuses the normalization rules in [`packages/mesh-core/src/delivery/manifest.ts`](../../packages/mesh-core/src/delivery/manifest.ts) (`normalizeRepositoryId` / `repositoryIdSchema`).
- **Local-only folders (`kind: "local-only"`):** folders without `remote.origin.url` receive `repoId = "local/<id>"` (opaque random identifier generated on bind) and reserve an editable `gitRemoteUrl: null` field for later promotion.

**`RegisteredRepository` (synced metadata — never carries local paths or credentials):**

| Field | Type | Notes |
| :--- | :--- | :--- |
| `repoId` | `string` | Lowercase `host/owner/repo` for Git repos, or `local/<id>` for local-only |
| `kind` | `"git" \| "local-only"` | Transitions once from `"local-only"` to `"git"` on promotion |
| `displayName` | `string` (`1..80` chars) | Sanitized user-facing repository label |
| `cloneUrl?` | `string` | Credential-free SSH or HTTPS clone URL (`undefined` when `local-only`) |
| `gitRemoteUrl` | `string \| null` | Reserved editable remote URL field for `local-only` repositories |
| `authorizedNodes` | `string[]` (`serverId[]`) | Explicit allowlist; defaults to empty or owner-selected nodes only |
| `createdAt` | non-negative integer | Unix epoch ms |
| `updatedAt` | non-negative integer | Unix epoch ms |

**`NodeRepoBinding` (node-local — never broadcast raw paths to peers):**

| Field | Type | Notes |
| :--- | :--- | :--- |
| `repoId` | `string` | References `RegisteredRepository.repoId` |
| `serverId` | `string` | Owning node `serverId` |
| `localPath?` | `string` | Absolute checkout path local to `serverId` |
| `projectId?` | `string` | Paseo project ID registered on `serverId` |
| `branch?` | `string` | Current checked-out branch name |
| `status` | `"bound" \| "missing" \| "cloning" \| "ambiguous" \| "error" \| "local-only"` | Observed binding state |
| `lastCheckedAt` | non-negative integer | Unix epoch ms |
| `error?` | `string` | Redacted diagnostic without secrets or external URLs with tokens |

Example records:

```json
{
  "repository": {
    "repoId": "github.com/acme/payments",
    "kind": "git",
    "displayName": "payments",
    "cloneUrl": "https://github.com/acme/payments.git",
    "gitRemoteUrl": "https://github.com/acme/payments.git",
    "authorizedNodes": ["srv_macbook", "srv_linux", "srv_win"],
    "createdAt": 1766215200000,
    "updatedAt": 1766215200000
  },
  "bindings": [
    { "repoId": "github.com/acme/payments", "serverId": "srv_macbook", "localPath": "~/Workspace/payments", "projectId": "prj_mac_1", "branch": "main", "status": "bound", "lastCheckedAt": 1766215200000 },
    { "repoId": "github.com/acme/payments", "serverId": "srv_linux", "status": "missing", "lastCheckedAt": 1766215200000 },
    { "repoId": "github.com/acme/payments", "serverId": "srv_win", "localPath": "D:\\work\\payments", "projectId": "prj_win_9", "branch": "feat/retry", "status": "bound", "lastCheckedAt": 1766215200000 }
  ]
}
```

### 3.2 Registration & Local-Only Promotion Flows

1. **Add by Git URL:**
   - Accept SSH or HTTPS URL without embedded credentials; reject `file://`, `ext::`, credentials, or malformed URLs.
   - Normalize to canonical `repoId` and persist clean `cloneUrl`.
   - Scan `paseo.projects.list()` across all reachable connected nodes to auto-match existing checkouts regardless of OS path differences (macOS, Linux, Windows).
   - Bind uniquely matched checkouts as `"bound"`. If a single node contains two or more matching checkouts, mark `"ambiguous"` until the owner picks one directory.
2. **Reference existing local Git folder / Paseo project:**
   - Run `git rev-parse --show-toplevel` and `git config --get remote.origin.url` with `shell: false` and hooks disabled (`core.hooksPath=/dev/null`).
   - If `origin` exists and normalizes cleanly, bind under canonical `repoId` and auto-match connected peers.
   - If no `origin` exists (or the folder is not yet a Git repository), bind as `kind: "local-only"` with `repoId = "local/<id>"` and editable `gitRemoteUrl: null`.
3. **Promote `local-only` → `git`:**
   - Owner supplies `gitRemoteUrl` later in the repository view or Matrix.
   - Validate URL (credential-free SSH/HTTPS; reject `file://` and `ext::`).
   - If the folder is not yet a Git repository, execute `git init` (`shell: false`).
   - Check existing `remote.origin.url`; if an `origin` already exists and normalizes to a different repository, fail closed with `CONFLICTING_ORIGIN` without modifying the remote.
   - Attach `git remote add origin -- <url>` (`shell: false`).
   - Recompute canonical `repoId`, atomically migrate `NodeRepoBinding`, `authorizedNodes`, and project team references from `local/<id>` to the new `repoId`, and immediately trigger cross-node matching and auto-clone eligibility.

### 3.3 Authorization & Per-Node Clone Root

- **Explicit allowlist:** every repository maintains `authorizedNodes: serverId[]`. Connecting a host in Paseo never grants repository access implicitly.
- **Per-node `defaultCloneRoot`:** configured node-locally (for example `~/Workspace`, `/srv/work`, or `D:\work`). Never synced across nodes.

### 3.4 Auto-Clone on Dispatch

When a task dispatches to an authorized node whose binding status is `"missing"`:

1. Verify `serverId` is present in `authorizedNodes` (otherwise fail closed with `REPO_NODE_UNAUTHORIZED`).
2. Compute a safe single-segment or normalized relative `<safeSlug>` from `repoId` (reject `..`, path separators escaping `defaultCloneRoot`, symlinks, and control characters).
3. Resolve destination `<defaultCloneRoot>/<safeSlug>` and confirm it stays strictly inside `defaultCloneRoot`.
4. If the destination already exists and is non-empty, fail closed with `CLONE_DESTINATION_EXISTS` without deleting or overwriting anything.
5. Set binding status to `"cloning"` and run `git clone --no-recurse-submodules -- <cloneUrl> <defaultCloneRoot>/<safeSlug>` with `shell: false` and `GIT_TERMINAL_PROMPT=0`, using that machine's native Git/SSH credentials.
6. Verify cloned `remote.origin.url` normalizes to the exact expected `repoId` (fail closed if mismatched).
7. Register/open the cloned directory as a Paseo project, persist `NodeRepoBinding` with `status: "bound"`, `localPath`, `projectId`, and current `branch`.
8. Create an isolated worktree via `paseo.workspaces.create({ source: { kind: "worktree", cwd } })`.
9. **Failure cleanup:** remove **only** an empty directory created by this clone attempt. Never remove pre-existing or non-empty directories. Surface actionable redacted diagnostics (`CLONE_AUTH_FAILED` or `CLONE_DESTINATION_EXISTS`).

### 3.5 Node × Directory Matrix View

Per-repository matrix rendering every authorized or matched node:

| Node | Link | Local Directory | Branch | Status | Actions |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Studio MacBook | `This machine` | `~/Workspace/payments` | `main` | `Bound` | Open · Revoke node |
| Build Box | `Daemon linked` | `/srv/work/payments` *(not yet present)* | — | `Not cloned · Auto-clone on dispatch` | Clone now · Bind folder · Revoke node |
| Win Desktop | `Daemon linked` | `D:\work\payments` | `feat/retry` | `Bound` | Open · Revoke node |
| Laptop Draft | `App connected` | `~/Projects/draft` | `main` | `Local-only` | Set Git remote · Bind folder |
| Secondary Box | `Daemon linked` | *(two checkouts detected)* | — | `Ambiguous` | Bind folder · Authorize / Revoke node |
| GPU Node | `Daemon linked` | `/srv/work/payments` | — | `Error` | Retry · Bind folder · Revoke node |

Supported row states: `Bound`, `Not cloned · Auto-clone on dispatch`, `Cloning`, `Ambiguous`, `Error`, `Local-only`. Supported row actions: `Bind folder`, `Clone now`, `Set Git remote`, `Authorize node`, `Revoke node`.

---

## 4. PN-03 — Global Member Library, Project Team Binding (`.agentmesh/team.json`), AI Auto-Tailoring & Multi-Host Collaboration (Phase 3 — Target)

### 4.1 Global Member Library (`MemberProfile`)

Reusable role definitions synced across owner nodes (not trapped inside a single device's local settings):

| Field | Type | Notes |
| :--- | :--- | :--- |
| `id` | `string` | Stable profile identifier |
| `name` | `string` (`1..64` chars) | Display and default role label |
| `avatar` | `string` | Preset gallery ID (never arbitrary remote URL) |
| `description` | `string` (`1..240` chars) | Concise role summary |
| `provider?` | `string` | Populated from live `PN-01` node providers; unset inherits executing node default |
| `model?` | `string` | Optional pinned model ID; unset inherits executing node/provider default |
| `modeId?` | `string` | Optional execution mode ID |
| `effort?` | `string` | Maps to Paseo `thinkingOptionId` at spawn |
| `instructions` | `string` | Reusable role workflow prompt |
| `skills` | `string[]` | Declared skill identifiers |
| `mcpServers` | `string[]` | Declared MCP server names configured on the executing node |
| `plugins` | `string[]` | Declared plugin identifiers |
| `updatedAt` | non-negative integer | Unix epoch ms for deterministic conflict resolution |

### 4.2 Project Team File (`<repo>/.agentmesh/team.json`, `version: 1`)

Primary cross-machine team sync mechanism via Git. Supports one-time import from `paseo-agent-team` `.agents/teams/*.json` files and an optional node-local override stored outside read-only repositories.

| Field | Type | Notes |
| :--- | :--- | :--- |
| `version` | `1` | Strict schema version |
| `goal` | `string` | Shared project objective |
| `orchestrator.workspace` | `string` | Relative workspace scope or `"."` |
| `orchestrator.provider` | `string` | Orchestrator provider ID |
| `orchestrator.model` | `string` | Orchestrator model ID |
| `orchestrator.modeId?` | `string` | Optional orchestrator mode |
| `orchestrator.effort?` | `string` | Optional thinking/effort level |
| `orchestrator.node?` | `string` | Optional preferred `serverId` |
| `members[].id` | `string` | Unique member ID inside the project team |
| `members[].profileId?` | `string` | Optional source `MemberProfile.id` |
| `members[].name` | `string` | Role name (`role=<name>`) |
| `members[].avatar?` | `string` | Preset gallery ID |
| `members[].description?` | `string` | Project-specific role summary |
| `members[].provider?` | `string` | Explicit provider override (no silent fallback) |
| `members[].model?` | `string` | Explicit model override (no silent fallback) |
| `members[].modeId?` | `string` | Explicit mode override (no silent fallback) |
| `members[].effort?` | `string` | Maps to `thinkingOptionId` |
| `members[].skills?` | `string[]` | Optional skills list |
| `members[].mcpServers?` | `string[]` | Optional MCP server list |
| `members[].plugins?` | `string[]` | Optional plugins list |
| `members[].placement` | `"auto" \| string` | `"auto"` or pinned authorized `serverId` |
| `members[].ownedFolders` | `string[]` | Repo-relative folder paths (no leading `/`, no `..`) |
| `members[].instructions` | `string` | Tailored instructions for this repository |
| `members[].checks?` | `string[]` | Optional verification commands/checks for the role |

Complete concrete example:

```json
{
  "version": 1,
  "goal": "Maintain payment retry logic, API contracts, and integration tests across macOS and Linux.",
  "orchestrator": {
    "workspace": ".",
    "provider": "codex",
    "model": "gpt-5.2-codex",
    "modeId": "auto",
    "effort": "high",
    "node": "srv_macbook"
  },
  "members": [
    {
      "id": "mem_backend",
      "profileId": "prof_rust_api",
      "name": "backend",
      "avatar": "preset:server",
      "description": "Owns HTTP handlers, queue consumers, and retry state transitions.",
      "provider": "claude",
      "model": "claude-sonnet-4-5",
      "modeId": "edit",
      "effort": "medium",
      "skills": ["api-design", "tdd"],
      "mcpServers": ["codegraph"],
      "plugins": [],
      "placement": "srv_linux",
      "ownedFolders": ["services/payments", "crates/retry"],
      "instructions": "Keep idempotency keys intact and run targeted unit tests before handing back.",
      "checks": ["cargo test -p retry"]
    },
    {
      "id": "mem_qa",
      "profileId": "prof_qa",
      "name": "qa",
      "avatar": "preset:shield",
      "description": "Reviews diffs and verifies edge-case regressions independently.",
      "provider": "codex",
      "model": "gpt-5.2-codex",
      "modeId": "review",
      "placement": "auto",
      "ownedFolders": ["tests/integration"],
      "instructions": "Verify failure modes in an isolated worktree without modifying production code."
    }
  ]
}
```

### 4.3 Read-Only Planner Agent Auto-Tailoring

Following `paseo-agent-team`'s proven pattern:

1. **Launch:** spawn a read-only Paseo Agent (`paseo.agents.create`) on a bound node with the repository checked out. Provide both:
   - `outputSchema` matching the draft tailoring payload (`members: [{ id, ownedFolders, instructions }]`), and
   - an explicit JSON example in the prompt (because not all providers enforce `outputSchema`).
2. **Read-only scope:** the Planner inspects repository layout, docs, and manifests without modifying any files.
3. **Fence-tolerant JSON extraction fallback:** parse output in strict order:
   1. Direct `JSON.parse` on raw reply text.
   2. Extract content inside a fenced ```` ```json ```` or ```` ``` ```` block.
   3. Extract the first balanced `{ ... }` JSON object.
   4. Validate against the strict schema and reject any `ownedFolders` path that escapes the repository root (`..` or leading `/`). If extraction or validation fails, fail closed with `PLANNER_INVALID_OUTPUT`.
4. **Human review loop:** present the draft with inline edit, **Undo / Redo**, and **Improve with AI** actions. Nothing touches `<repo>/.agentmesh/team.json` until the owner clicks **Save / Apply**.

### 4.4 Multi-Host Orchestrator Delegation & Role Session Lifecycle

1. Read `<repo>/.agentmesh/team.json` (applying any node-local override configured for a read-only repository); fail closed with `TEAM_CONFIG_INVALID` on parse or schema error.
2. Resolve the target node for each member: local host or an authorized remote Paseo Connected Host (`paseo.hosts.client(serverId)`), checking `authorizedNodes` first and disposing every opened remote handle in `finally`.
3. Ensure the repository is `"bound"` on the target node (running `PN-02` auto-clone if `"missing"` and authorized).
4. Create an isolated worktree via `paseo.workspaces.create({ source: { kind: "worktree", cwd } })`.
5. Validate the requested `provider`, `model`, and `modeId` against the target node's live capability snapshot (`PN-01`). Never silently substitute another provider, model, or mode — fail closed with `CAPABILITY_UNAVAILABLE`.
6. Check for an existing unarchived agent labeled `role=<name>` in that workspace/task scope:
   - Reuse it via `send` if present.
   - Otherwise spawn a new native Paseo agent named `<role>#<4HEX>` (4 uppercase hex characters).
7. Pass exact `provider`, `model`, `modeId`, `thinkingOptionId` (mapped from `effort`), `systemPrompt`, and `mcpServers`.
8. Drive live multi-host status and approval visibility directly from Paseo's native agent tree (`parentAgent`, `status`, `pendingPermissions`).

---

## 5. PN-04 — Cross-Node Sync & Fail-Closed Error Matrix (No Hub, No etcd)

### 5.1 Sync Responsibility Matrix

| Tier | Mechanism | Data Stored / Synced | Never Contains |
| :--- | :--- | :--- | :--- |
| **Git-synced** | Repository commits & pushes | `<repo>/.agentmesh/team.json`, source code, tests, branches | Credentials, daemon passwords, local paths, `defaultCloneRoot` |
| **App aggregation / lightweight Ed25519 peer sync** | Open Paseo App registry (`PN-01`) + optional direct signed sync (no Hub, no `etcd`) | Global `MemberProfile[]`, `RegisteredRepository` metadata (`repoId`, `cloneUrl`, `displayName`, `kind`), `authorizedNodes` allowlists, live node presence | Raw local checkout paths, native Git/provider tokens, relay keys, admin keys |
| **Node-local only** | OS / Paseo local storage | `NodeRepoBinding.localPath`, `defaultCloneRoot`, native Git/SSH and provider credentials, Paseo daemon passwords/relay keys, AI-worker isolated keys, read-only repo local team overrides | Shared across untrusted or AI-worker sessions |

### 5.2 Fail-Closed Error Matrix

| Error Code | Trigger | Fail-Closed Behavior (Zero Silent Fallback) | Actionable Recovery |
| :--- | :--- | :--- | :--- |
| `NODE_OFFLINE` | Target `serverId` is `offline`, `error`, or `disabled` | Block dispatch and remote probe; do not reroute pinned work to another node | Reconnect the host or switch placement explicitly to an online authorized node |
| `NODE_APP_ONLY_UNAVAILABLE` | Target node is `app-only` and the Paseo App / phone is closed | Block headless handoff; never fabricate daemon reachability or export credentials | Reopen the Paseo App, or link the host once in Paseo Connected Hosts for phone-off execution |
| `REPO_NODE_UNAUTHORIZED` | Dispatch targets a node missing from `authorizedNodes` | Refuse access, clone, and agent launch with zero side effects | Explicitly authorize the node in the repository's Node × Directory Matrix |
| `CLONE_AUTH_FAILED` / `CLONE_DESTINATION_EXISTS` | Native Git clone authentication fails, or target path already exists and is non-empty | Stop before worktree creation; delete **only** an empty newly created directory; leave pre-existing files untouched | Fix native Git/SSH credentials on the target node or clear/bind the existing directory manually |
| `CONFLICTING_ORIGIN` | Promoting a `local-only` folder whose existing `remote.origin.url` differs from `gitRemoteUrl` | Refuse remote overwrite and keep binding in `local-only` / `error` state | Verify the intended remote URL or resolve the existing `origin` explicitly in Git |
| `PLANNER_INVALID_OUTPUT` | Planner reply fails raw JSON, fenced block, balanced `{ ... }`, or strict schema / `ownedFolders` checks | Reject draft; never modify `<repo>/.agentmesh/team.json` | Inspect redacted parse error, retry Planner, or use **Improve with AI** / manual edit |
| `CAPABILITY_UNAVAILABLE` | Requested `provider`, `model`, or `modeId` is missing or not ready on the target node | Refuse agent spawn; never silently substitute a different provider, model, or mode | Install/enable the capability on that node, or update the member's profile/team entry |
| `TEAM_CONFIG_INVALID` | `<repo>/.agentmesh/team.json` fails JSON parsing or `version: 1` schema validation | Block Orchestrator delegation; preserve file on disk | Fix the reported schema field or restore a valid revision from Git |

---

## 6. Acceptance Criteria Matrix (PN-01.1..PN-04.3)

| ID | Observable pass condition | Evidence tag | Current status |
| :--- | :--- | :--- | :--- |
| `PN-01.1` | `mesh.paseo-nodes` discovers `self` and daemon-linked hosts with live capabilities while legacy Hub discovery is unready (`ready: false`) and without blocking `Machines` or `Teams`. | `@core`, `@paseo` | Verified locally at `e814b7c` |
| `PN-01.2` | `mergePaseoNodes` / `mergeClientPaseoNodes` coalesce strictly by `serverId` (never display `name`), deduplicate `null` `serverId` only by `registrationId`, apply deterministic status/source/sort order, and sanitize names (preserving Unicode and `·`, rejecting URLs, `@`, controls, `>80` chars). | `@core`, `@paseo` | Verified locally at `e814b7c` |
| `PN-01.3` | Remote capability probes time out at `5_000 ms`, always call `remote.dispose()` on success/throw/late resolution, isolate failures to `"Capabilities unavailable"`, and hide all prior host rows on query error/pause with `"Paseo host status unknown. Refresh to check again."`. | `@paseo` | Verified locally at `e814b7c` |
| `PN-01.4` | `nodes` enforces the `128`-host cap (`max 129` with `self`), discloses `"Showing the first 128 of <total> saved hosts."` when `total > 128`, and renders cleanly across compact mobile and wide desktop layouts with App-only caption. | `@paseo` | Verified locally at `e814b7c` |
| `PN-01.5` | Real multi-machine Paseo session displays daemon-linked and App-connected hosts with accurate live provider/model counts, cleans up App-only entries on unmount/close, and works without any `google/agentmesh` Hub. | `@live` | Pending (untested) |
| `PN-02.1` | SSH SCP, `ssh://`, and HTTPS URLs normalize to identical lowercase `host/owner/repo` `repoId` (stripping `.git`, rejecting credentials/`file://`/`..`), and `paseo.projects.list()` auto-matches existing checkouts across macOS, Linux, and Windows. | `@core`, `@paseo` | Target pending |
| `PN-02.2` | Local folders without `origin` bind as `local/<id>` with editable `gitRemoteUrl`; supplying a valid URL promotes to canonical `repoId` and migrates bindings; conflicting existing `origin` fails closed with `CONFLICTING_ORIGIN`. | `@core`, `@paseo` | Target pending |
| `PN-02.3` | Dispatching to any host absent from `authorizedNodes` fails closed with `REPO_NODE_UNAUTHORIZED` and performs zero clone or agent-launch side effects. | `@core`, `@paseo` | Target pending |
| `PN-02.4` | Dispatching to an authorized `"missing"` node runs `git clone --no-recurse-submodules -- <cloneUrl> <defaultCloneRoot>/<safeSlug>`, rejects traversal and non-empty collisions, verifies normalized `origin`, creates an isolated worktree, and deletes only an empty newly created directory on failure. | `@core`, `@paseo`, `@live` | Target pending |
| `PN-02.5` | Node × Directory Matrix displays every authorized/matched node with per-node path, branch, all 6 statuses, and Bind/Clone/Set Git remote/Authorize/Revoke actions across compact and wide layouts. | `@paseo`, `@live` | Target pending |
| `PN-03.1` | Global `MemberProfile` library syncs across owner nodes and populates `provider`/`model`/`modeId` from live `PN-01` capabilities while allowing unset defaults to inherit from the executing node. | `@core`, `@paseo` | Target pending |
| `PN-03.2` | `<repo>/.agentmesh/team.json` (`version: 1`) round-trips via Git, imports `paseo-agent-team` `.agents/teams/*.json` once, and supports node-local overrides for read-only repositories. | `@core`, `@paseo` | Target pending |
| `PN-03.3` | Read-only Planner Agent inspects a repository without edits using `outputSchema` + JSON example + fence-tolerant extraction fallback; invalid output fails closed with `PLANNER_INVALID_OUTPUT`; UI supports Undo/Redo, Improve with AI, and explicit Save/Apply. | `@paseo`, `@live` | Target pending |
| `PN-03.4` | Orchestrator delegates across local and authorized remote Paseo Connected Hosts, reuses unarchived `role=<name>` agents via `send` before spawning `<role>#<4HEX>`, passes exact `provider`/`model`/`modeId`/`thinkingOptionId`/`systemPrompt`/`mcpServers`, and never silently substitutes capabilities. | `@core`, `@paseo`, `@live` | Target pending |
| `PN-03.5` | Native Paseo agent tree (`parentAgent`, `status`, `pendingPermissions`) accurately reflects multi-host active tasks and permission prompts with zero `invokePluginRpc` dependency. | `@paseo`, `@live` | Target pending |
| `PN-04.1` | Sync boundary enforcement guarantees Git carries only `.agentmesh/team.json` and code, peer sync carries zero local paths or credentials, and AI-worker sessions never receive admin or sync keys. | `@core`, `@paseo` | Target pending |
| `PN-04.2` | Closing the Paseo App/phone leaves daemon-linked Connected Hosts reachable while surfacing `NODE_APP_ONLY_UNAVAILABLE` for App-only hosts without attempting credential export or `paseo.hosts.add()`. | `@paseo`, `@live` | Target pending |
| `PN-04.3` | Every row in the Section 5.2 Fail-Closed Error Matrix produces its exact error code, zero silent fallback, and actionable recovery message in automated tests. | `@core`, `@paseo` | Target pending |
