# Paseo-Native Mesh and Agent Teams Specification

Governs [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md). Defines the concrete data contracts, RPCs, discovery and merge semantics, Git-fingerprint repository registry, global Member Library, project team file, enforced read-only Planner auto-tailoring, unified idempotent dispatch, cross-node sync, fail-closed error matrix, and acceptance criteria (`PN-01`–`PN-04`).

| Spec | Phase | Status at `637eaa1` | Evidence Boundary |
| :--- | :--- | :--- | :--- |
| `PN-01` | Phase 1 | **Implemented and locally verified at `637eaa1`** | `42` focused pass; `676` full pass / `11` skipped — local only (new `PN-01.2`/`PN-01.3` checks passed at `637eaa1`, not `e814b7c`); `@live` multi-machine pending |
| `PN-02` | Phase 2 | **Approved target** ([proposed remote Git design](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02)) | Not yet implemented or live-verified; headless cold inspect/clone and absent target endpoints return `REMOTE_GIT_ENTRY_UNAVAILABLE` |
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
2. **Explicit per-repository node authorization (separating `read` vs. `execute`):** only owner-authorized nodes may inspect, clone, or execute work for a repository. `read` and `execute` are distinct operations under that single repository authorization:
   - Nodes without `read` authorization must not inspect `remote.origin.url`, read repository metadata, or bind the repository.
   - `execute` requires `read` and is granted separately; revoking `read` clears `execute`, and restoring `read` never restores `execute`.
   - The **receiving host's** local authorization record is authoritative and MUST be rechecked before every side effect (clone, worktree creation, agent launch, or `send` to an existing session). Neither stale synced copies on the sender nor prior open sessions/retries bypass revocation.

**Standalone single-task delegation & non-Paseo scope:** Per [ADR-0013](../adr/0013-mesh-product-boundary.md), a single authorized task delegation MUST work without any team or `<repo>/.agentmesh/team.json`. Enrolled non-Paseo `acp://` workers and `a2a://` experts remain a separate non-Paseo track governed by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) and [`MS01`–`MS09`](mesh/README.md), not conflated with Paseo-native `PN-01`–`PN-04`.

### 1.2 No Hub, No `etcd`, No Unapproved Fallbacks

- No mandatory `google/agentmesh` Hub or Router startup gate (retires blocking Hub startup from [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) for Paseo-native discovery and collaboration).
- No `etcd` consensus cluster or managed-etcd voter quorum (supersedes [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) and `spec/managed-raft` `ADR-0015`).
- **No fallback to Hubs, `etcd`, terminals, prompts, or undocumented RPCs:** missing capabilities or unsupported remote operations fail closed with explicit diagnostics. Never route control commands through interactive terminals, agent prompts, private daemon RPCs, a `google/agentmesh` Hub, or `etcd`.
- **Preserved continuity invariants:** where autonomous recovery is not backed by exclusive authority, current lease validity, independent recovery evidence, verified route, and eligible executor, protected workers stop at lease expiry and automatic takeover stays blocked fail closed.

### 1.3 Honest Paseo `0.21.3` SDK Boundaries

All specifications in this document operate strictly within installed Paseo `0.21.3` declarations:

1. **No credential export for `paseo.hosts.add()`:** plugins cannot export daemon passwords or relay keys to automatically call `paseo.hosts.add()`. App-only hosts aggregate only while the Paseo App is open. Headless, phone-off cross-host execution requires one-time linking in Paseo Connected Hosts.
2. **No `invokePluginRpc` on public `PaseoApi`:** cross-host operations must use native `PaseoApi` surfaces (`hosts.list()`, `hosts.client(serverId)`, `providers`, `projects`, `workspaces`, `agents`) rather than calling remote plugin RPCs directly.
3. **Two distinct remote Git paths & verified `workspace.create.before` hook limits on Paseo `0.21.3`:**
   - *App-selected host `B` → `B`'s own plugin server (`useRpc` / `server.handle`, [Paseo Plugins](https://paseo.sh/docs/reference/plugins)):* selecting `B` makes `B` the local `self` of that surface — the recommended primary path ([proposed design](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02), not implemented; details in `§3.4`). Plugin handler context makes **no** claim of exposing caller identity or proving owner-vs-agent distinction.
   - *Daemon `A` → `B` via `paseo.hosts.client(B)` ([Paseo Connected Hosts](https://paseo.sh/docs/server/connected-hosts)):* `projects.list()` returns `projectRootPath`, `projectKind`, and `projectDisplayName` without `remote.origin.url`; `workspaces.create()` supports `directory`/`worktree` only; public `PaseoApi` lacks `invokePluginRpc`. No new generic daemon Git RPC and no production clone in the 30 s `workspace.create.before` hook ([`scripts/probe-paseo-git.mjs`](../../scripts/probe-paseo-git.mjs), `1/1 pass` loopback mechanism check). Never auto-forward from `A` or silently run Git on `A`.
4. **Public `PaseoAgentCreateOptions` shape (`@getpaseo/client` `dist/index.d.ts:183–210`):** `cwd: string` is top-level (NOT `config.cwd`), and `config.provider: string` encodes `provider/model` as a single string (NO `config.model`). `config` also accepts `modeId?`, `thinkingOptionId?`, `options?`, `systemPrompt?`, `toolPolicy?`, and `mcpServers?: Record<string, McpServerConfig>` (an object map, never a string array, requiring provider `mcpServers: true`). Top-level options include `idempotencyKey?`, `outputSchema?`, `parent?`, `title?`, `prompt?`, `labels?`, and `metadata?`.

---

## 2. PN-01 — Paseo-Native Node Discovery & Connection (Phase 1 — Verified Locally in Working Tree)

**Default startup contract · 2026-12-22.** On macOS, Windows, Linux and Docker, the selected daemon supplies identity and discovery. Enabling the plugin suffices. The optional `enableGoogleAgentMesh` host setting explicitly enables or disables Google startup. If absent, honor an explicit Unix/TCP transport, node path, config path, node data directory, `AGENTMESH_DATA_DIR`, direct Mesh MCP or enabled Anchor. A platform directory, old cache, saved token or configured port alone is insufficient. Disabling the integration stops its owned resources while preserving external services and saved data.

In native mode `mesh.status` returns `runtime: "paseo"`, readiness and the sanitized self entry. `mesh.peers` and `mesh_discover_peers({})` return the same directory as `mesh.paseo-nodes` without capability probes. `nodes` contains self and daemon routes. The Google `peers` list is empty and there is no fabricated local peer ID. A nonempty service filter returns `UNSUPPORTED_FILTER`. A missing or unreadable directory returns `PASEO_HOSTS_UNAVAILABLE`, no hosts and no fallback. A valid empty directory still contains self. Run checks reads the current directory without a Google preflight. Only the discovery tool is contributed for native sessions. Google service tools and diagnostics remain scoped to that opt-in route. The native node view remains available even during a Google outage.

### 2.1 Implementation File Map

| Layer | File | Responsibility |
| :--- | :--- | :--- |
| Core | [`packages/mesh-core/src/delivery/paseo-nodes.ts`](../../packages/mesh-core/src/delivery/paseo-nodes.ts) | `paseoNodeStatusSchema`, `paseoNodeLinkKindSchema`, `paseoNodeCapabilitiesSchema`, `paseoNodeEntrySchema`, `sanitizePaseoHostName`, `mergePaseoNodes` |
| Shared RPC | [`packages/paseo-plugin/shared/paseo-nodes.ts`](../../packages/paseo-plugin/shared/paseo-nodes.ts) | `paseoProviderCapabilitySchema`, `paseoNodesRpc` (`mesh.paseo-nodes`), `sanitizeClientPaseoHostName`, `mergeClientPaseoNodes` |
| Server handler | [`packages/paseo-plugin/server/paseo-nodes.ts`](../../packages/paseo-plugin/server/paseo-nodes.ts) | `registerPaseoNodes`, `paseo.hosts.list()`, pre-probe `mergePaseoNodes`, unified `inspectCapabilities(paseo, serverId?)`, shared `5_000 ms` deadline, single-call `disposeRemote` |
| Server wiring | [`packages/paseo-plugin/index.server.ts`](../../packages/paseo-plugin/index.server.ts) | Calls `registerPaseoNodes(server)` unconditionally without waiting for Hub discovery |
| Client directory | [`packages/paseo-plugin/client/app-nodes.ts`](../../packages/paseo-plugin/client/app-nodes.ts) | Live App hosts from `useHosts()` and identity-checked reads through `getPaseoClient(serverId)` |
| Shared provider mapping | [`packages/paseo-plugin/shared/paseo-capabilities.ts`](../../packages/paseo-plugin/shared/paseo-capabilities.ts) | Provider filtering, model and mode limits, common probe timeout |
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
| `hostId?` | `string` (`1..128` chars) | Foreground Paseo App host handle only; never grants or modifies daemon-link state |
| `name` | `string` (`1..80` chars) | Sanitized display label |
| `status` | `PaseoNodeStatus` | Authoritative daemon-observed status for `daemon-linked` entries; always `"online"` for `self` |
| `enabled` | `boolean` | Authoritative daemon-observed enabled flag for `daemon-linked` entries; always `true` for `self` |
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

- A single Overview or Machines view subscribes to [`useHosts()`](https://paseo.sh/docs/reference/plugins#discover-hosts-and-target-another-host). Paseo mounts one selected screen. The old 0.1.6 registry of mounted views could show only two hosts when the App had four.
- Map only a valid server ID, sanitized label and App status to each `app-only` observation. Treat `idle` as offline. A disconnected App row stays visible without claiming a connection or showing stale capabilities. Remove it when Paseo removes the host.
- After merging, only online App-only rows borrow `getPaseoClient(serverId)`. Within one five-second budget, verify `api.hosts.list().self.serverId` against the requested ID before calling `providers.snapshot()` and `projects.list()`. Keep sanitized provider fields and the project count. On mismatch, cancellation, timeout or transport failure, discard the result. Show a redacted capability failure for that row without failing healthy siblings.
- Reacquire the API on every probe, including manual refresh and reconnection. Paseo owns the shared App handle. The plugin disposes only its separately opened daemon clients. Stop observing an App-only row on disconnect, removal or unmount.
- No App observation writes a daemon registration, exports a connection string or becomes a server-side discovery result. The authenticated App connection remains available independently of other host views.

### 2.5 Deterministic Merge-by-`serverId` Rules

Both `mergePaseoNodes` (`packages/mesh-core/src/delivery/paseo-nodes.ts`) and `mergeClientPaseoNodes` (`packages/paseo-plugin/shared/paseo-nodes.ts`) implement these input-order-independent rules:

1. **`self` pinning:** `self` is always returned at index `0` with `linkKind: "self"`, `status: "online"`, and `enabled: true`. When `self.serverId !== null`, any matching `daemonHosts` entry is removed so `self` is never duplicated. App records matching `self.serverId` supply only `hostId` and an empty `name` fallback (`target.name ||= host.name`), never altering `self`'s `status`, `enabled`, or `capabilities`.
2. **Primary key:** non-null `serverId` matches strictly by `serverId`. Hosts are **never** collapsed by display `name`.
3. **Unresolved registrations:** entries with `serverId === null` deduplicate **only** by `registrationId` within the same source (`daemonHosts` or `appHosts`). A `null` `serverId` without `registrationId` never coalesces and never matches `self`.
4. **Whole-row same-source selection (`selectRoutes` / `compareRoutes`):** select one complete source record per key **before** probing — never mix one registration's route with another route's availability or capability snapshot:
   - **`daemon-linked` (most restrictive whole row wins):** `enabled: false` before `true` → lower status priority (`disabled < error < offline < connecting < online`) → code-unit smaller `registrationId` → code-unit smaller `hostId` → non-empty `providers` → higher `observedAt` → higher `providers.length` → code-unit smaller `name` → canonical serialized snapshot tie-breaker. The server runs `mergePaseoNodes` before probing so only the single winning `online && enabled` daemon route per `serverId` is probed.
   - **`app-only` (highest-availability whole row wins):** higher status priority (`online > connecting > offline > error > disabled`) → `enabled: true` before `false` → code-unit smaller `hostId` → code-unit smaller `registrationId` → capability/name/canonical snapshot tie-breakers.
5. **Cross-source App enrichment (never overrides daemon state):** when a resolved non-null `serverId` matches `self` or a `daemon-linked` row, App supplies **only** `hostId` (if present) and fills an empty `name` (`target.name ||= host.name`), never altering `linkKind`, `status`, `enabled`, `registrationId`, or `capabilities`. When the `daemon-linked` row is unavailable (`status !== "online" || !enabled`) and the App observes the same `serverId`, the UI renders `"App connected · Background route unavailable"`. When an online, enabled daemon row has a different App label, show it as a secondary name. Background or headless dispatch MUST always re-verify the originating daemon's direct `daemon-linked` state (`status === "online" && enabled === true`) and live capabilities.
6. **Sort order after `self`:** status priority descending → `daemon-linked` before `app-only` → `name.localeCompare` → `(serverId ?? registrationId ?? "").localeCompare` → code-unit `serverId` → `compareRoutes`.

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

- **Polling.** Refresh the daemon directory and each eligible App-only capability query every `10_000 ms` with `retry: false` and `gcTime: 0`. The App directory subscription itself updates immediately. Manual refresh includes active App-only probes.
- **Fail-closed refresh:** when `query.isError || query.isPaused`, all prior host rows are hidden immediately and replaced with `"Paseo host status unknown. Refresh to check again."`.
- **Directory error redaction:** if `paseo.hosts.list()` fails, the handler throws `"Paseo host directory unavailable."` without exposing underlying transport strings or URLs.
- **`server_id_mismatch` pre-probe override:** when a daemon host entry carries `host.error?.code === "server_id_mismatch"`, override its `status` (including `"online"`) to `"error"` **before** `mergePaseoNodes` and capability probing so no remote probe runs and zero raw error text leaks *(new guard and test added after `637eaa1`)*.
- **Single `5_000 ms` total remote probe budget:** unified `inspectCapabilities(paseo, serverId?)` runs only for `self` and winning `daemon-linked` rows with `includeCapabilities && enabled && status === "online" && serverId !== null && serverId !== selfServerId`. A **single** shared `5_000 ms` deadline (`CAPABILITY_TIMEOUT_MS`, unref'd timer) via `Promise.race([work, timeout])` spans `paseo.hosts.client(serverId)` connection AND subsequent `readProviders` + `readProjectCount` calls.
- **Exactly-once `remote.dispose()` even when late:** `disposeRemote` uses a `disposed` guard so every opened remote client is disposed **at most once and always once** across normal return, thrown error (`.finally`), total-budget timeout, and late `paseo.hosts.client(serverId)` resolution after timeout.
- **Isolated probe failure:** a timed-out or failing remote probe returns `{ providers: [], projectCount: 0, observedAt, error: "Capabilities unavailable" }` without failing sibling hosts.
- **Display cap disclosure:** `allHosts` is sliced to `paseoHostLimit` (`128`), making `nodes.length <= 129`. Whenever `total > 128`, the UI discloses: `"Showing the first 128 of <total> saved hosts."`. The UI reserves room for all returned daemon rows and fills the remaining slots with App-only rows. Disclose any omitted App-only count separately.

*(The new `PN-01.2`/`PN-01.3` checks — whole-row restrictive selection, App conflict notice, single `5_000 ms` total budget, late single `dispose()`, and `query.isPaused` hide — passed locally at `637eaa1`: `42` focused pass, `676` full pass / `11` skipped, not at `e814b7c`. Live multi-machine verification remains pending.)*

**Single-screen evidence · 2026-12-22.** The 0.1.7 candidate ran in Paseo Web 0.22.2 with four isolated 0.21.3 daemons on one Mac. The selected daemon had one saved link. Wide Overview and compact Machines showed four online, one daemon link with a different App label, two App-only connections and four provider summaries. Stopping one App-only daemon removed its capabilities and reduced the count to three. Restart restored the count and providers without manual refresh. The saved directory still held one link. This exercise does not establish cross-platform or headless execution.

### 2.8 Responsive Read-Only UI Rules

- Uses React Native primitives and Paseo theme tokens only (portable across Desktop, Web, iOS, and Android).
- **Compact layout (`layout.compact`):** single-column vertical stack (`padding: 12`).
- **Wide layout:** wrapping multi-column card grid (`flexBasis: 280`, `flexGrow: 1`, `padding: 14`).
- **Labels.** Retain `This machine` and `Daemon linked`. Use `App connected` for online App-only hosts and `App host` for other App-only rows. Explain that the selected daemon has no background connection to those hosts. Show `App connected · Background route unavailable` when an App connection overlaps a disabled or unavailable daemon route. Count a merged row once according to its selected route.
- **Non-blocking integration:** `client/mesh-screen.tsx` mounts `PaseoNodesView` at the top of `Machines` regardless of legacy Hub status. On `Teams`, Hub unavailability displays `"Discovery unavailable · Paseo nodes remain active."` without blocking teams or flipping them stale.

---

## 3. PN-02 — Git-Fingerprint Repository Registry, Read/Execute Authorization, Auto-Clone & Node × Directory Matrix (Phase 2 — Target)

### 3.1 Raw URL Validation, Canonical Identity & Data Schema

**Mandatory raw URL validation BEFORE fingerprinting (`validateGitRemoteUrl`):**

[`packages/mesh-core/src/delivery/manifest.ts`](../../packages/mesh-core/src/delivery/manifest.ts)'s `normalizeRepositoryId` strips credentials inside `new URL()` and accepts `http://`, so it **cannot** validate untrusted Git URLs on its own. Every input URL, persisted `cloneUrl`/`gitRemoteUrl`, and post-clone `remote.origin.url` MUST pass strict raw validation **before** computing `repoId`, persisting, or invoking Git:

| Input Pattern | Result | Notes |
| :--- | :--- | :--- |
| `https://host/owner/repo[.git]` | **Accept** | Empty username and password, no query string, no fragment, no `..`/`%2e%2e`/`.`, no backslash, no control/whitespace chars |
| `ssh://[user@]host[:port]/owner/repo[.git]` | **Accept** | Optional username (`^[A-Za-z0-9._-]+$`) with **no** `:password`, no query/fragment, no traversal |
| `[user@]host:owner/repo[.git]` (SCP-like) | **Accept** | Optional username (`^[A-Za-z0-9._-]+$`) with **no** `:password`, host `>= 2` chars (rejects single-letter Windows drive paths) |
| `http://...`, `git://...`, `file://...`, `ext::...` | **Reject (`INVALID_GIT_URL`)** | Unencrypted or local/command-execution schemes forbidden |
| `https://user:pass@host/...`, `ssh://user:pass@host/...`, `https://token@host/...`, `?token=...` | **Reject (`INVALID_GIT_URL`)** | Any embedded credential or query parameter forbidden |
| `../`, `/..`, `%2e%2e`, `/./`, `\`, leading `-`, whitespace, control chars | **Reject (`INVALID_GIT_URL`)** | Path traversal, option injection, and parser differentials forbidden |

After `validateGitRemoteUrl` succeeds, normalize to lowercase `host/owner/repo` (stripping `.git`). Folders without `remote.origin.url` receive `repoId = "local/<id>"` (`kind: "local-only"`) with editable `gitRemoteUrl: null`.

**`RegisteredRepository` (synced metadata — never carries local paths or credentials; receiver grants remain authoritative):**

| Field | Type | Notes |
| :--- | :--- | :--- |
| `repoId` | `string` | Lowercase `host/owner/repo` for Git repos, or `local/<id>` for local-only |
| `kind` | `"git" \| "local-only"` | Transitions once from `"local-only"` to `"git"` on promotion |
| `displayName` | `string` (`1..80` chars) | Sanitized user-facing repository label |
| `cloneUrl?` | `string` | Validated credential-free SSH or HTTPS clone URL (`undefined` when `local-only`) |
| `gitRemoteUrl` | `string \| null` | Reserved editable remote URL field for `local-only` repositories |
| `authorizedNodes` | `Record<string, { read: boolean; execute: boolean }>` | Explicit per-node advisory mirror; **defaults to `{}`**. `execute: true` requires `read: true`. Revoking `read` clears `execute`; restoring `read` never restores `execute`. The **receiving host's local record** is always authoritative |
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
| `status` | `"bound" \| "missing" \| "unknown" \| "cloning" \| "ambiguous" \| "error" \| "local-only"` | `"unknown"` MUST be used whenever remote `origin` cannot be inspected (never report `"missing"`) |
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
    "authorizedNodes": {
      "srv_macbook": { "read": true, "execute": true },
      "srv_linux": { "read": true, "execute": false },
      "srv_win": { "read": true, "execute": true }
    },
    "createdAt": 1766215200000,
    "updatedAt": 1766215200000
  },
  "bindings": [
    { "repoId": "github.com/acme/payments", "serverId": "srv_macbook", "localPath": "~/Workspace/payments", "projectId": "prj_mac_1", "branch": "main", "status": "bound", "lastCheckedAt": 1766215200000 },
    { "repoId": "github.com/acme/payments", "serverId": "srv_linux", "status": "unknown", "lastCheckedAt": 1766215200000, "error": "REMOTE_GIT_ENTRY_UNAVAILABLE" },
    { "repoId": "github.com/acme/payments", "serverId": "srv_win", "localPath": "D:\\work\\payments", "projectId": "prj_win_9", "branch": "feat/retry", "status": "bound", "lastCheckedAt": 1766215200000 }
  ]
}
```

### 3.2 Registration & Local-Only Promotion Flows

1. **Authorized-only inspection:** NEVER inspect `remote.origin.url`, read repository metadata, or bind a repository on any node lacking receiver-confirmed `read: true`.
2. **Add by Git URL:**
   - Validate raw URL with `validateGitRemoteUrl` first (fail closed with `INVALID_GIT_URL`).
   - Normalize to canonical `repoId` and persist clean `cloneUrl`.
   - On the local host (`self`) with `read: true`, inspect local Git checkouts directly: a **unique** checkout matching `repoId` binds as `"bound"`; **two or more** checkouts matching the same `repoId` on the same node mark `"ambiguous"` until the owner chooses one directory.
   - **Remote auto-matching (`App-selected B` proposed vs. `daemon-A → B` blocked):** via daemon-`A` → `B` (`hosts.client(B)`), `paseo.projects.list()` omits `remote.origin.url` and public `PaseoApi` lacks `invokePluginRpc`, so headless daemon-`A` → `B` remote auto-matching remains **blocked** (`REMOTE_GIT_ENTRY_UNAVAILABLE`). The proposed documented path is [App-selected `B` (`useRpc`/`server.handle`)](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02) (**not implemented**), where `B` inspects locally as `self` using the same unique-vs-ambiguous rule after verifying `self` and receiver-local `read: true`. Until implemented and inspected, unreadable nodes MUST report **`"unknown"`** — NEVER infer `"missing"`, NEVER auto-forward or run Git on `A`, and NEVER route through terminals/prompts/private RPCs.
3. **Reference existing local Git folder / Paseo project (`self`):**
   - Run `git rev-parse --show-toplevel` and `git config --get remote.origin.url` with `shell: false` and hooks disabled (`core.hooksPath=/dev/null`).
   - If `origin` exists, pass it through `validateGitRemoteUrl` before normalizing to `repoId` (invalid raw `origin` fails closed with `INVALID_GIT_URL`).
   - If no `origin` exists (or the folder is not yet a Git repository), bind as `kind: "local-only"` with `repoId = "local/<id>"` and editable `gitRemoteUrl: null`.
4. **Promote `local-only` → `git`:**
   - Validate raw `gitRemoteUrl` with `validateGitRemoteUrl` before touching Git.
   - If the folder is not yet a Git repository, execute `git init` (`shell: false`).
   - Check existing `remote.origin.url`:
     - If an `origin` already exists, validate it via `validateGitRemoteUrl`; if it normalizes to the **same** `repoId`, treat it as idempotent and proceed with migration without failing or re-adding `origin`.
     - If the existing `origin` fails raw validation or normalizes to a **different** `repoId`, fail closed with `CONFLICTING_ORIGIN` (or `INVALID_GIT_URL`) without modifying Git config.
   - If no `origin` exists, attach `git remote add origin -- <url>` (`shell: false`).
   - Recompute canonical `repoId`, atomically migrate `NodeRepoBinding`, `authorizedNodes`, and project team references from `local/<id>` to the new `repoId`. Cross-node remote matching remains `"unknown"` until a supported target-host entry exists.

### 3.3 Authorization & Per-Node Clone Root

- **Receiver-authoritative `read` / `execute` grants:** connecting a host in Paseo never grants repository `read` or `execute`. Each target host persists its own authoritative grant record; synced `authorizedNodes` entries are advisory UI metadata only.
- **Per-node `defaultCloneRoot`:** configured node-locally (for example `~/Workspace`, `/srv/work`, or `D:\work`). Never synced across nodes.

### 3.4 Binding-Only Auto-Clone (App-Selected `B` Proposed; Daemon-`A` → `B` Blocked on `0.21.3`)

**Cloning only binds the repository — it never creates a worktree.** Worktree creation occurs strictly once per attempt inside `§4.4` after pre-dispatch idempotency persistence and receipt lookup.

- **Scope split (no new key tier, Hub, listener, or private APIs):**
  - *App-selected `B` (`useRpc`/`server.handle` + durable `B` job first, [proposed design](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02), **not implemented**):* owner explicitly selects `B` + repo and triggers `prepare` or `delegate` (no implicit clone from grant). Block `grant` and `prepare` if the host cannot establish owner-only access — never infer owner-only access from RPC metadata. `B` validates `self` + receiver-local grants, resolves URL/paths/credentials locally, serializes per repo with durable atomic admission (`operationId` + `digest`) and separate acceptance vs. completion receipts, recovers lost replies by re-fetching `status` with `B` selected, survives phone-off once durably accepted, and handles kill/restart without replaying revoked/mismatched/consumed operations. **Never** run production `git clone` inside the 30 s `workspace.create.before` waiting hook and add **no** new generic daemon Git RPC.
  - *Optional headless `A` → `B` `workspaces.create` (strictly ready-only, verified mechanism in [`scripts/probe-paseo-git.mjs`](../../scripts/probe-paseo-git.mjs)):* permitted **only** for real workspace creation once `B` is already ready for a **preapproved specific operation/attempt** on `B` (no arbitrary remote inputs; `metadata` is reference only, never permission, a control channel, or an agent launch). No same-key resume/polling (same key replays `PREPARING` without running hook); cached success bypasses hook and is never auth for subsequent effects. A fresh `idempotencyKey` requires **definite refusal + reconciled absence + `B` confirmed ready + a new grant**; unknown outcomes must be reconciled and never blindly retried. Because the routed response exposes `B`'s checkout directory, do not claim zero path exposure; block if unacceptable.
  - *Headless daemon-`A` → `B` cold inspect/clone (**blocked** on `0.21.3`):* stock `0.21.3` exposes no supported remote endpoint to read local Git config or run cold `git clone` on another daemon. Cold requests to an unprepared/uncloned `B` MUST fail closed with `REMOTE_GIT_ENTRY_UNAVAILABLE`. Do NOT auto-forward, silently run Git on `A`, or fall back to terminals, agent prompts, private RPCs, `google/agentmesh` Hubs, or `etcd`.
- **Target contract on `B` (App-selected `B` and local `self`):**
  1. Target receiver rechecks local `read: true && execute: true` authorization (otherwise fail closed with `REPO_NODE_UNAUTHORIZED` / `REPO_EXECUTION_UNAUTHORIZED`).
  2. Target re-validates raw `cloneUrl` via `validateGitRemoteUrl`.
  3. Derive safe relative `<safeSlug>` from `repoId` (reject `..`, separators escaping `defaultCloneRoot`, symlinks, and control characters) and verify `<defaultCloneRoot>/<safeSlug>` stays strictly within `defaultCloneRoot`.
  4. If the destination already exists and is non-empty, fail closed with `CLONE_DESTINATION_EXISTS` without deleting or overwriting anything.
  5. Set binding status to `"cloning"` and execute `git clone --no-recurse-submodules -- <cloneUrl> <defaultCloneRoot>/<safeSlug>` with `shell: false` and `GIT_TERMINAL_PROMPT=0`, using that machine's native Git/SSH credentials.
  6. Validate cloned `remote.origin.url` via `validateGitRemoteUrl` and verify its normalized `repoId` matches the expected `repoId` (fail closed if mismatched).
  7. Register/open the cloned directory as a Paseo project and persist `NodeRepoBinding` with `status: "bound"`, `localPath`, `projectId`, and current `branch`.
  8. **Failure cleanup:** remove **only** an empty directory created by this clone attempt. Never remove pre-existing or non-empty directories. Surface actionable redacted diagnostics (`CLONE_AUTH_FAILED`, `CLONE_DESTINATION_EXISTS`, or `INVALID_GIT_URL`).

### 3.5 Node × Directory Matrix View

Per-repository matrix rendering every authorized or explicitly bound node:

| Node | Link | Access | Local Directory | Branch | Status | Actions |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Studio MacBook | `This machine` | `Read + Execute` | `~/Workspace/payments` | `main` | `Bound` | Open · Revoke execute / read |
| Build Box | `Daemon linked` | `Read only` | `/srv/work/payments` *(remote origin unreadable on `0.21.3`)* | — | `Unknown` | Grant execute · Revoke read |
| Win Desktop | `Daemon linked` | `Read + Execute` | `D:\work\payments` | `feat/retry` | `Bound` | Open · Revoke execute / read |
| Laptop Draft | `App connected` | `Read only` | `~/Projects/draft` | `main` | `Local-only` | Set Git remote · Grant execute |
| Secondary Box | `Daemon linked` | `Read only` | *(two local checkouts detected)* | — | `Ambiguous` | Bind folder · Revoke read |
| GPU Node | `Daemon linked` | `Read + Execute` | `/srv/work/payments` | — | `Error` | Retry · Bind folder · Revoke |

Supported row states: `Bound`, `Not cloned · Auto-clone on dispatch` (only when `B` itself reports confirmed absence), `Unknown` (default whenever `origin` has not been inspected on `B`), `Cloning`, `Ambiguous`, `Error`, `Local-only`. Supported row actions: `Bind folder`, `Clone now` (explicit owner trigger on App-selected `B`; disabled with `REMOTE_GIT_ENTRY_UNAVAILABLE` on headless daemon-`A` → `B`), `Set Git remote`, `Grant / Revoke read`, `Grant / Revoke execute`.

---

## 4. PN-03 — Global Member Library, Project Team Binding (`.agentmesh/team.json`), Enforced Read-Only Planner & Unified Idempotent Dispatch (Phase 3 — Target)

Standalone single-task delegation requires **no** team, Member Library entry, or `<repo>/.agentmesh/team.json` ([ADR-0013](../adr/0013-mesh-product-boundary.md)). Team files and profiles are optional organization configuration layered over the same unified dispatch flow in `§4.4`.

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
| `mcpServers` | `string[]` | **Server names only** — never commands, paths, env vars, or secrets; resolved against allowlisted local definitions on the target host |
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
| `members[].name` | `string` | Role display name (`role=<name>`) |
| `members[].avatar?` | `string` | Preset gallery ID |
| `members[].description?` | `string` | Project-specific role summary |
| `members[].provider?` | `string` | Explicit provider override (zero silent fallback) |
| `members[].model?` | `string` | Explicit model override (zero silent fallback) |
| `members[].modeId?` | `string` | Explicit mode override (zero silent fallback) |
| `members[].effort?` | `string` | Maps to `thinkingOptionId` |
| `members[].skills?` | `string[]` | Optional skills list |
| `members[].mcpServers?` | `string[]` | **Names only**; target host resolves each name to its allowlisted `McpServerConfig` |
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

### 4.3 Runtime-Enforced Read-Only Planner Agent Auto-Tailoring

Following `paseo-agent-team`'s structured planning pattern with mandatory runtime enforcement:

1. **Runtime read-only gate (fail closed):** before launching the Planner, confirm the target provider supports a verified read-only `modeId` or restrictive `toolPolicy` that blocks file writes and mutating shell/external commands at runtime. If the selected provider/mode cannot enforce read-only execution at runtime, **refuse to launch** with `PLANNER_READONLY_UNSUPPORTED`. Never rely solely on prompt wording or post-hoc output validation.
2. **Launch:** spawn the enforced read-only Paseo Agent (`paseo.agents.create`) on a bound node with receiver-confirmed `read` + `execute` access, supplying:
   - `outputSchema` matching the draft tailoring payload (`members: [{ id, ownedFolders, instructions }]`), and
   - an explicit JSON example in the prompt (because not all providers enforce `outputSchema`).
3. **Fence-tolerant JSON extraction fallback:** parse output in strict order:
   1. Direct `JSON.parse` on raw reply text.
   2. Extract content inside a fenced ```` ```json ```` or ```` ``` ```` block.
   3. Extract the first balanced `{ ... }` JSON object.
   4. Validate against the strict schema and reject any `ownedFolders` path that escapes the repository root (`..` or leading `/`). If extraction or validation fails, fail closed with `PLANNER_INVALID_OUTPUT`.
4. **Human review loop:** present the draft with inline edit, **Undo / Redo**, and **Improve with AI** actions. Nothing touches `<repo>/.agentmesh/team.json` until the owner clicks **Save / Apply**.

### 4.4 Unified Idempotent Dispatch & Public Paseo `0.21.3` `PaseoAgentCreateOptions` Mapping

This flow applies identically to **standalone single-task delegation (no team)** and **team-member delegation** (when optional `<repo>/.agentmesh/team.json` is supplied; fail closed with `TEAM_CONFIG_INVALID` if present and invalid):

1. **Persist durable dispatch intent first:** before any remote create, clone, or `send`, durably record `{ targetServerId, repoId, baseRevision, goalId, taskId, attemptId, memberId?, normalizedConfigDigest, idempotencyKey }`. `normalizedConfigDigest` MUST cover **all effective inputs**, including task `prompt`, `targetServerId`, `repoId`, `baseRevision`, `provider`, `model`, `modeId`, `effort`, `instructions`, `ownedFolders`, and `mcpServers`.
2. **Receipt-first lookup & idempotency (no implicit spawn):** inspect stored receipts for `idempotencyKey`:
   - Identical `normalizedConfigDigest` with a confirmed workspace/session receipt → reuse that existing worktree and session (zero duplicate worktree or agent on phone disconnect/retry), **only** after step 3 re-verifies receiver authorization and matching config.
   - Same `idempotencyKey` with a different `normalizedConfigDigest` → fail closed with `DISPATCH_CONFLICT` (no implicit spawn).
   - Unmatched receipt or prior submission with an unknown outcome (lost reply / timeout before receipt) → hold as `DISPATCH_OUTCOME_UNKNOWN` for reconciliation (no implicit spawn of a second worktree or execution).
   - Revoked authorization → fail closed with `REPO_EXECUTION_UNAUTHORIZED` (no implicit spawn or `send`).
3. **Direct daemon link (remote only) & authoritative receiver authorization recheck:**
   - Local `self` executes locally and requires **no** direct remote daemon link.
   - For remote targets (`targetServerId !== selfServerId`), re-verify the originating daemon's direct `daemon-linked` state (`status === "online" && enabled === true`; never accept App foreground visibility as sufficient for background dispatch).
   - On every target (local or remote), re-verify the receiving host's current local `read: true && execute: true` grant before creating a workspace, launching an agent, or calling `send` on an existing session. Revocation blocks retries and previously opened sessions even if the sender still caches an older synced grant.
4. **Resolve repository binding:** require `status === "bound"` on the target node. Run `§3.4` binding-only clone **only** when `status === "missing"` is confirmed by target `B` (App-selected `B` `prepare`/`delegate` target, not implemented); when `status === "unknown"` or on headless daemon-`A` → `B` cold dispatch to an unprepared/uncloned `B`, fail closed with `REMOTE_GIT_ENTRY_UNAVAILABLE`.
5. **Exact public Paseo `0.21.3` `PaseoAgentCreateOptions` mapping (`@getpaseo/client` `dist/index.d.ts:183–210`, zero silent downgrade):**

| Team / Task Input | Public `PaseoAgentCreateOptions` Field | Validation / Failure Behavior |
| :--- | :--- | :--- |
| Attempt worktree `cwd` | `cwd` *(top-level, NOT `config.cwd`)* | Bound to the single attempt worktree created in step 6 |
| `provider` + `model` | `config.provider` *(single `"provider/model"` string, NO `config.model`)* | Provider must be `ready === true` and `model` selectable on target node or fail closed (`CAPABILITY_UNAVAILABLE`) |
| `modeId` | `config.modeId` | Must exist in target provider's `modes` or fail closed (`CAPABILITY_UNAVAILABLE`) |
| `effort` | `config.thinkingOptionId` | Passed verbatim when set; unsupported value fails closed (`CAPABILITY_UNAVAILABLE`) |
| `instructions` + `ownedFolders` | `config.systemPrompt` | Combined scoped instructions |
| `mcpServers: string[]` (names only) | `config.mcpServers: Record<string, McpServerConfig>` | Target host verifies provider capability (`mcpServers: true`) and resolves every name against its allowlisted local MCP server definitions; missing/disallowed server or unsupported provider fails closed (`MCP_SERVER_UNAVAILABLE`) |
| Dispatch key / role metadata | `idempotencyKey`, `outputSchema?`, `parent?`, `title?`, `prompt?`, `labels?` | Top-level options fields |

   Never silently substitute or drop any requested `provider`, `model`, `modeId`, `effort`, or `mcpServers` entry.
6. **One worktree per attempt & explicit receipt-gated launch/reuse:**
   - **Confirmed matching receipt:** return the prior result/handle **without** sending the same prompt again, and reuse the confirmed workspace.
   - **New authorized follow-up:** call `send` on the existing unarchived agent keyed by `(taskId, attemptId, memberId)` (never solely by display label `role=<name>`) **only** for a new authorized follow-up after re-verifying matching config and current receiver `execute` grant.
   - **No previous submission:** on **`B`-local creation**, create **one** isolated worktree via `paseo.workspaces.create({ source: { kind: "worktree", cwd }, idempotencyKey })` using `B`'s own verified local `cwd`, persist its receipt immediately, and spawn a new native Paseo agent labeled `<role>#<4HEX>` (4 uppercase hex characters) with the mapped `PaseoAgentCreateOptions`. On the optional bounded headless `A` → `B` path, the caller omits `cwd`/`projectId`/`agent`, and `B`'s target hook supplies `B`'s own local `cwd` only once `B` is ready and preapproved.
   - **Mismatch, revocation, or unknown state:** any digest/config mismatch (`DISPATCH_CONFLICT`), revocation (`REPO_EXECUTION_UNAUTHORIZED`), or unmatched/unknown receipt (`DISPATCH_OUTCOME_UNKNOWN`) MUST stop fail closed with zero create, spawn, or resend.
7. **Native visibility & disposal:** drive multi-host status and approval visibility from Paseo's native agent tree (`parentAgent`, `status`, `pendingPermissions`) with zero `invokePluginRpc` dependency, and dispose every opened `paseo.hosts.client(serverId)` handle once in `finally`.

---

## 5. PN-04 — Cross-Node Sync & Fail-Closed Error Matrix (No Hub, No etcd)

### 5.1 Sync Responsibility Matrix

| Tier | Mechanism | Data Stored / Synced | Never Contains |
| :--- | :--- | :--- | :--- |
| **Git-synced** | Repository commits & pushes | `<repo>/.agentmesh/team.json` (optional; `mcpServers` names only), source code, tests, branches | Credentials, daemon passwords, local paths, `defaultCloneRoot`, MCP commands/env secrets |
| **App aggregation / lightweight Ed25519 peer sync** | Open Paseo App registry (`PN-01` foreground visibility only) + optional direct signed sync (no Hub, no `etcd`) | Global `MemberProfile[]`, `RegisteredRepository` metadata (`repoId`, `cloneUrl`, `displayName`, `kind`), advisory `authorizedNodes` mirror, live foreground presence | Authoritative receiver grant overrides, raw local checkout paths, native Git/provider tokens, MCP server configs, relay keys, admin keys |
| **Node-local only** | OS / Paseo local storage | Authoritative receiver `read`/`execute` grants & revocations, durable dispatch intent & receipts, `NodeRepoBinding.localPath`, `defaultCloneRoot`, allowlisted local `McpServerConfig` definitions, native Git/SSH and provider credentials, Paseo daemon passwords/relay keys, AI-worker isolated keys, read-only repo local team overrides | Shared across untrusted or AI-worker sessions; note that native routed `workspaces.create` returns `B`'s checkout directory in its response — **do not claim zero path exposure**, never copy that path into synced peer state, and block if path disclosure is unacceptable |

### 5.2 Fail-Closed Error Matrix

| Error Code | Trigger | Fail-Closed Behavior (Zero Silent Fallback) | Actionable Recovery |
| :--- | :--- | :--- | :--- |
| `NODE_OFFLINE` | Direct daemon link for target `serverId` is `offline`, `error`, or `disabled` (even if App foreground is online) | Block dispatch and remote probe; never accept App visibility as daemon readiness or reroute pinned work | Reconnect/enable the host in Paseo Connected Hosts or explicitly change placement |
| `NODE_APP_ONLY_UNAVAILABLE` | Target node is `app-only` and the Paseo App / phone is closed | Block headless handoff; never fabricate daemon reachability or export credentials | Reopen the Paseo App, or link the host once in Paseo Connected Hosts for phone-off execution |
| `REPO_NODE_UNAUTHORIZED` | Target node lacks receiver-confirmed `read: true` | Refuse `origin` inspection, binding, clone, and launch with zero side effects | Explicitly grant repository `read` on the receiving host |
| `REPO_EXECUTION_UNAUTHORIZED` | Target node has `read: true` without receiver-confirmed `execute: true` (or grant was revoked) | Block clone, worktree creation, agent launch, and `send` to previously opened sessions (stale sender copies ignored) | Explicitly grant repository `execute` on the receiving host |
| `REMOTE_GIT_ENTRY_UNAVAILABLE` | Headless daemon-`A` → `B` (`hosts.client(B)`) cold inspect/clone, or missing target endpoint/plugin on App-selected `B` | Mark binding `unknown` (never `missing`); refuse remote clone; never auto-forward, run Git on `A`, or fall back to terminal, prompt, private RPC, Hub, or `etcd` | Install/enable the target endpoint on `B` and select `B` in the App (`useRpc`/`server.handle`, proposed target), or bind locally on `B` |
| `INVALID_GIT_URL` | Raw remote URL uses `http://`, `git://`, `file://`, `ext::`, embedded password/token, query/fragment, `..`/`%2e%2e`, backslash, control char, or leading `-` | Reject before fingerprinting, saving `cloneUrl`, or invoking Git | Provide a clean credential-free `https://`, `ssh://`, or SCP-like `[user@]host:path` URL |
| `CLONE_AUTH_FAILED` / `CLONE_DESTINATION_EXISTS` | Native Git clone authentication fails, or target path already exists and is non-empty | Stop before binding; delete **only** an empty newly created directory; leave pre-existing files untouched | Fix native Git/SSH credentials on the target node or clear/bind the existing directory manually |
| `CONFLICTING_ORIGIN` | Promoting a `local-only` folder whose existing `remote.origin.url` differs from `gitRemoteUrl` | Refuse remote overwrite and keep binding in `local-only` / `error` state | Verify the intended remote URL or resolve the existing `origin` explicitly in Git |
| `DISPATCH_CONFLICT` / `DISPATCH_OUTCOME_UNKNOWN` | Reused `idempotencyKey` has a different payload digest, or prior submission outcome was lost before receipt | Reject mutation or hold for reconciliation; never create a second worktree or execution blindly | Inspect recorded intent/target state and reconcile before issuing a new attempt |
| `PLANNER_READONLY_UNSUPPORTED` | Selected Planner provider/mode cannot enforce read-only execution at runtime | Refuse Planner launch; never rely on prompt text or output validation alone | Select a provider/mode with runtime-enforced read-only `modeId` or `toolPolicy` |
| `PLANNER_INVALID_OUTPUT` | Planner reply fails raw JSON, fenced block, balanced `{ ... }`, or strict schema / `ownedFolders` checks | Reject draft; never modify `<repo>/.agentmesh/team.json` | Inspect redacted parse error, retry Planner, or use **Improve with AI** / manual edit |
| `CAPABILITY_UNAVAILABLE` | Requested `provider`, `model`, `modeId`, or `effort` is missing or not ready on the target node | Refuse agent spawn; never silently substitute or downgrade | Install/enable the exact capability on that node, or update the task/profile explicitly |
| `MCP_SERVER_UNAVAILABLE` | Provider lacks `mcpServers` support or a requested name is absent from target host's allowlisted local MCP definitions | Refuse agent spawn; never drop requested MCP servers or copy remote configs over Git | Enable provider MCP support or configure the named server locally on the target node |
| `TEAM_CONFIG_INVALID` | `<repo>/.agentmesh/team.json` fails JSON parsing or `version: 1` schema validation | Block team delegation; preserve file on disk | Fix the reported schema field or restore a valid revision from Git |

---

## 6. Acceptance Criteria Matrix (PN-01.1..PN-04.4)

| ID | Observable pass condition | Evidence tag | Current status |
| :--- | :--- | :--- | :--- |
| `PN-01.1` | `mesh.paseo-nodes` discovers `self` and daemon-linked hosts with live capabilities while legacy Hub discovery is unready (`ready: false`) and without blocking `Machines` or `Teams`. | `@core`, `@paseo` | Verified locally (`e814b7c` + `637eaa1`) |
| `PN-01.2` | `mergePaseoNodes` / `mergeClientPaseoNodes` keep `self` first, coalesce strictly by `serverId` (never display `name`), deduplicate `null` `serverId` only by `registrationId`, pick one restrictive whole daemon row (`selectRoutes`/`compareRoutes`) before probing, keep same-source merges order-independent, prevent App from overriding daemon `status`/`enabled`/`capabilities` (rendering `"App connected · Background route unavailable"` on conflict), override `server_id_mismatch` to `"error"` before probing with zero raw error leak *(new guard/test after `637eaa1`)*, and sanitize names (preserving Unicode and `·`, rejecting URLs, `@`, controls, `>80` chars). *(Discovery, UI, and no-probe only; background dispatch denial is tracked under `PN-04.2`.)* | `@core`, `@paseo` | Verified locally at `637eaa1` (`42` focused pass; `676` full pass / `11` skipped; new checks not at `e814b7c`; `server_id_mismatch` guard/test added after `637eaa1`) |
| `PN-01.3` | Unified `inspectCapabilities` enforces one shared `5_000 ms` total remote deadline spanning `paseo.hosts.client(serverId)` and reads, disposes every opened remote client exactly once even on late resolution (`disposeRemote`), isolates failures to `"Capabilities unavailable"`, and hides all prior host rows on `query.isError` and `query.isPaused` with `"Paseo host status unknown. Refresh to check again."`. | `@paseo` | Verified locally at `637eaa1` (`42` focused pass; `676` full pass / `11` skipped; new checks not at `e814b7c`) |
| `PN-01.4` | `nodes` enforces the `128`-host cap (`max 129` with `self`), discloses `"Showing the first 128 of <total> saved hosts."` when `total > 128`, and renders across compact mobile and wide desktop layouts with App-only caption. | `@paseo` | Verified locally (`e814b7c` + `637eaa1`) |
| `PN-01.5` | One screen lists all four online App hosts, deduplicates a shared daemon route, shows differing labels, reads capabilities and follows disconnect, reconnect and removal without a Hub or additional pairing. | `@paseo`, `@live` | Local single-screen regression and four-daemon loopback verified. Physical multi-machine check pending. |
| `PN-02.1` | `+` Valid `https://`, `ssh://` (with optional username), and SCP-like `[user@]host:path` URLs pass `validateGitRemoteUrl` and normalize to identical lowercase `host/owner/repo`; unique local match binds `"bound"` and `>=2` matches mark `"ambiguous"`. `-` `http://`, `git://`, `file://`, `ext::`, embedded password/token, query string, `..`/`%2e%2e`, backslashes, whitespace/controls, and leading `-` reject with `INVALID_GIT_URL` before fingerprinting or Git execution. | `@core`, `@paseo` | Target pending |
| `PN-02.2` | `+` Local folders without `origin` bind as `local/<id>` with editable `gitRemoteUrl`; valid URL promotion migrates bindings cleanly (identical existing `origin` handled idempotently). `-` Different or invalid existing `origin` fails closed with `CONFLICTING_ORIGIN` / `INVALID_GIT_URL` leaving Git config untouched. | `@core`, `@paseo` | Target pending |
| `PN-02.3` | `+` `read: true` permits authorized inspection. `-` Node without `read` refuses `origin` inspection/binding (`REPO_NODE_UNAUTHORIZED`); `read: true` without `execute: true` blocks clone/worktree/launch/send (`REPO_EXECUTION_UNAUTHORIZED`); revoking `read` clears `execute`, and stale sender copies or open sessions cannot bypass receiver revocation. | `@core`, `@paseo` | Target pending |
| `PN-02.4` | `+` App-selected `B` (proposed target, see `§3.4` and [`owner-workflow.md`](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02)) executes `inspect`/`prepare`/`status` on explicit owner action with durable `operationId` + `digest` receipts, blocks `grant`/`prepare` without owner-only access (never inferred from RPC metadata), survives phone-off once accepted, and clones **binding only** without creating a worktree while preserving `--no-recurse-submodules`, traversal/collision checks, post-clone raw `origin` validation, and empty-dir-only cleanup; optional ready-only headless `workspaces.create` stays within the `§3.4` bounds ([`scripts/probe-paseo-git.mjs`](../../scripts/probe-paseo-git.mjs), `1/1 pass` loopback mechanism check). `-` Cold headless daemon-`A` → `B` or missing target endpoint on App-selected `B` returns `REMOTE_GIT_ENTRY_UNAVAILABLE`, shows `Unknown` (never `missing`), and never auto-forwards, runs on `A`, or falls back to terminals, prompts, private RPCs, Hubs, or `etcd`. | `@core`, `@paseo`, `@live` | Target pending (App-selected `B` proposed; cold `A` → `B` blocked; loopback hook probe passed only as mechanism check) |
| `PN-02.5` | Node × Directory Matrix displays per-node path, branch, separate `Read`/`Execute` state, all 7 statuses (including `Unknown`), and actions across compact and wide layouts. | `@paseo`, `@live` | Target pending |
| `PN-03.1` | Global `MemberProfile` library syncs across owner nodes, keeps `mcpServers` as names only, and populates provider/model options from live `PN-01` capabilities. | `@core`, `@paseo` | Target pending |
| `PN-03.2` | `+` `<repo>/.agentmesh/team.json` (`version: 1`) round-trips via Git, imports `.agents/teams/*.json` once, and supports read-only repo local overrides. `+` Standalone single-task delegation runs with zero team or `team.json`. `-` Malformed `team.json` fails closed (`TEAM_CONFIG_INVALID`). | `@core`, `@paseo` | Target pending |
| `PN-03.3` | `+` Runtime-enforced read-only Planner inspects without edits using `outputSchema` + JSON example + fence-tolerant extraction + Undo/Redo + Improve with AI + explicit Save/Apply. `-` Provider/mode unable to enforce read-only at runtime rejects launch (`PLANNER_READONLY_UNSUPPORTED`); invalid JSON fails closed (`PLANNER_INVALID_OUTPUT`). | `@paseo`, `@live` | Target pending |
| `PN-03.4` | `+` Lost-reply / phone-disconnect retry with identical `idempotencyKey` and digest returns the original worktree and single execution; session lookup uses `(taskId, attemptId, memberId)` (disambiguating identical role names); local `self` requires no direct remote daemon link. `-` Same `idempotencyKey` with changed digest fails closed (`DISPATCH_CONFLICT`); unmatched/unknown receipt holds for reconciliation (`DISPATCH_OUTCOME_UNKNOWN`) with no implicit spawn. | `@core`, `@paseo`, `@live` | Target pending |
| `PN-03.5` | Native Paseo agent tree (`parentAgent`, `status`, `pendingPermissions`) accurately reflects multi-host active tasks and permission prompts with zero `invokePluginRpc` dependency. | `@paseo`, `@live` | Target pending |
| `PN-03.6` | `+` Public `PaseoAgentCreateOptions` maps top-level `cwd`, `config.provider` as single `"provider/model"` string, `config.modeId`, `config.thinkingOptionId`, `config.systemPrompt`, and target-resolved `config.mcpServers` objects. `-` Missing provider/model/mode/effort fails closed (`CAPABILITY_UNAVAILABLE`); missing/unsupported MCP fails closed (`MCP_SERVER_UNAVAILABLE`) with zero silent downgrade or drop. | `@core`, `@paseo`, `@live` | Target pending |
| `PN-04.1` | Sync isolation guarantees Git carries no secrets/paths/MCP commands, peer sync carries no local paths or authoritative grant overrides, and AI workers never receive admin/sync/relay keys. | `@core`, `@paseo` | Target pending |
| `PN-04.2` | `-` Background dispatch to a `daemon-linked` host that is `disabled`, `offline`, or `error` fails closed with `NODE_OFFLINE` even while App foreground is online (unimplemented target, moved from `PN-01.2`). `+`/`-` Closing the Paseo App/phone keeps daemon-linked Connected Hosts reachable while surfacing `NODE_APP_ONLY_UNAVAILABLE` for App-only hosts without credential export or `paseo.hosts.add()`. | `@core`, `@paseo`, `@live` | Target pending |
| `PN-04.3` | Every row in the Section 5.2 Fail-Closed Error Matrix produces its exact error code, zero silent fallback (no Hub, `etcd`, terminal, or prompt fallback), and actionable recovery message. | `@core`, `@paseo` | Target pending |
| `PN-04.4` | Continuity invariant: single execution authority per protected write, worker stops at lease expiry, and missing exclusive authority, independent recovery evidence, route, or eligible executor blocks automatic takeover fail closed (zero `etcd` or Hub mandate). | `@core`, `@paseo`, `@live` | Target pending |
