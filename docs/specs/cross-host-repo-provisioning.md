# Cross-Host Repository Provisioning Specification (`0.7.0`)

- **Status:** Implemented · `0.7.0` (core, Seam 2 real-Git + E2EE integration tests, failover & UI verified; live multi-host verification pending Paseo host deployment with `projectless_workspaces`)
- **Scope:** `@agentmesh/core` (`routing.ts`, `dispatch.ts`, `failover.ts`, `repo-provision.ts`) + `@agentmesh/paseo` (`shared/routing.ts`, `shared/repos.ts`, `shared/failover.ts`, `server/routing.ts`, `server/repo-provision.ts`, `server/dispatch.ts`, `server/failover.ts`, `client/machine-inspector.tsx`, `client/modals.tsx`, `index.server.ts`)
- **Builds On:** [ADR-0018](../adr/0018-pure-paseo-full-mesh.md), [ADR-0019](../adr/0019-task-level-lease-failover.md), [ADR-0020](../adr/0020-hybrid-e2ee-mesh-file-transfer.md), [ADR-0021](../adr/0021-projectless-ephemeral-and-repo-provisioning.md), [Ephemeral Projectless Dispatch](ephemeral-projectless-dispatch.md), and [Mesh File Transfer (`0.6.0`)](mesh-file-transfer.md)

---

## 1. Goal & Architectural Boundaries

Allow explicit, opt-in cross-host dispatch of **project-bound Git tasks** onto an online Paseo host that does not yet have that repository checked out—by transferring the repository over the existing `0.6.0` Hybrid E2EE Transfer plane (`git bundle`) or cloning from a credential-stripped remote URL, then opening an isolated workspace and launching the agent.

### Core Invariants

1. **Explicit opt-in only:** Default `provisionRepo` is `"never"`. Existing callers never trigger hidden repo transfers or clones.
2. **Commit-only boundary:** `git bundle` packages committed Git objects for the requested `ref` / `HEAD` only. Untracked files, `.env`, secrets, and uncommitted working-tree modifications are **never** bundled or transferred.
3. **Zero remote credential dependency (bundle path):** Target hosts need no SSH keys, GitHub tokens, or PATs to receive private repositories via `provisionRepo: "bundle"`.
4. **Zero project-list pollution by default (`registerAsProject: false`):** Because Paseo automatically registers any non-managed `worktree` or `directory` path in `projects.list()`, default provisioning stores a bare cache under `~/.paseo/plugins/agentmesh-v2/repo-cache/<repoKey>.git` and clones locally (`git clone --local`) into a Paseo `managed_directory` workspace (`projectId: null`). Only explicit `registerAsProject: true` (request or host policy) lands into `reposRoot/<repoName>` and registers a permanent Paseo project via `worktree`.
5. **No secret or topology leakage:** Strip any embedded `user:pass@` or token from `remote.origin.url` before storing, passing to workers, or writing remote configs; never emit raw URLs, IPs, credentials, or host paths beyond sanitized project names in RPC/MCP/UI outputs.

---

## 2. Contracts & Schema Extensions

### 2.1 Request Extensions (`mesh_plan_task`, `mesh_dispatch_task`, `mesh_failover_dispatch`)

```ts
export const repoProvisionModeSchema = z.enum(["never", "bundle", "clone", "auto"]);
export type RepoProvisionMode = z.infer<typeof repoProvisionModeSchema>;

export const repoProvisionOptionsSchema = z.strictObject({
  /** Git ref/branch/commit on source repo to provision (default: source HEAD). */
  ref: z.string().regex(/^[A-Za-z0-9._/@^~-]{1,128}$/).optional(),
  /** false (default): bare cache + Paseo managed_directory; true: reposRoot/<name> + Paseo worktree project. */
  registerAsProject: z.boolean().optional(),
  /** Optional explicit source host holding the canonical Git repo (default: coordinator self). */
  sourceServerId: serverIdSchema.optional(),
  /** Hard cap on bundle size in bytes (default: 209_715_200 = 200 MiB, max: 2_147_483_648 = 2 GiB). */
  maxBundleBytes: z.number().int().min(1024 * 1024).max(2_147_483_648).optional(),
});
```

- `provisionRepo?: "never" | "bundle" | "clone" | "auto"` (default `"never"`).
- `provisionOptions?: RepoProvisionOptions` (only valid when `provisionRepo !== "never"`; passing `provisionOptions` with `provisionRepo: "never"` or with `workspaceMode: "ephemeral"` or with explicit `cwd` fails closed with `DISPATCH_CONFIG_INVALID`).
- When `provisionRepo !== "never"`, `requiresLocalState: true` still runs Stage 0 normally (note: committed unpushed changes CAN be offloaded with `provisionRepo: "bundle"` when `requiresLocalState` is `false`/omitted; uncommitted working-tree edits still require `requiresLocalState: true` to stay in session).

### 2.2 Coordinator-Local Host Policy Extension (`routing.json` v2)

Additive optional fields on `HostRoutingPolicy`:

```ts
reposRoot?: string;                 // Optional target root for registerAsProject: true (e.g. "~/repos" or "C:\\repo")
registerProvisionedRepos?: boolean; // Host-level default for registerAsProject when request omits it (default: false)
```

Precedence for effective `registerAsProject`:
`request.provisionOptions?.registerAsProject ?? targetHostPolicy?.registerProvisionedRepos ?? false`.

### 2.3 Candidate Evaluation & Route Summary Extensions

- `RouteCandidateEvaluation` adds:
  - `requiresRepoProvision?: boolean` (`true` when the target host does not currently have `project` in `projects.list()`, `provisionRepo !== "never"`, and a valid source repo exists).
- `DispatchRouteSummary` adds:
  - `provisioned?: boolean`
  - `provisionStrategy?: "bundle" | "bundle-incremental" | "clone"`
  - `registeredAsProject?: boolean`

### 2.4 Fail-Closed Error Codes

Additive codes on `dispatchErrorCodeSchema`:

| Error Code | Trigger | Side Effects |
| --- | --- | --- |
| `REPO_SOURCE_NOT_FOUND` | Source host (self or `sourceServerId`) does not have a unique Git (`kind: "git"`) repository matching `project`, or source host is offline/unverified. | None |
| `REPO_BUNDLE_TOO_LARGE` | Generated bundle exceeds `maxBundleBytes` (and mode is `"bundle"`, or `"auto"` with no usable remote `origin` URL). | Temp bundle deleted |
| `REPO_PROVISION_FAILED` | Git bundle creation, E2EE transfer, remote unpack/clone, or checkout failed or timed out. | Temp files/workspaces cleaned best-effort |
| `REPO_PATH_CONFLICT` | `registerAsProject: true` target path `reposRoot/<repoName>` already exists and is not the same Git repository. | Existing directory untouched |
| `PROJECTLESS_UNSUPPORTED` | `registerAsProject: false` target Paseo runtime does not support/expose `managed_directory` workspaces. | None (or best-effort cleanup) |

---

## 3. Provision-Aware Deterministic Routing (`planRoute`)

1. **Eligibility (`Stage 1`):**
   - If `provisionRepo === "never"` (default): unchanged (`PROJECT_NOT_FOUND` disqualifies hosts lacking the project).
   - If `provisionRepo !== "never"`:
     - Hosts where `resolveTargetProject()` returns `PROJECT_NOT_FOUND` are **not** disqualified for missing the project; instead they are marked `requiresRepoProvision: true`.
     - If the host **does** have the project but it is `PROJECT_AMBIGUOUS` or `PROJECT_BLOCKED`, it remains disqualified (provisioning never bypasses `blocks.json` or ambiguity).
     - `blocks.json` is ALSO checked for `(targetServerId, [project, sourceProject.name, repoKey])` so explicitly blocking a project on a target host blocks provisioning it there too.
     - All other hard gates (`drain`, `reserved`, `AT_CAPACITY`, `LOAD_UNAVAILABLE`, `OS_MISMATCH`, `ARCH_MISMATCH`, `TAG_MISMATCH`, `CAPABILITY_UNAVAILABLE`, `NODE_IDENTITY_MISMATCH`, `HOST_EXCLUDED`) remain strictly enforced.
2. **Soft Ranking (`Stage 2`):**
   - Insert **already-present project preference** right after `projectAffinityRank` (or as Step 1 ahead of affinity when a pinned host isn't set — specifically: `requiresRepoProvision === false` ranks strictly ahead of `requiresRepoProvision === true`, then existing 7-step ranking applies).
   - Result: if any eligible host already has the project checked out and has capacity, Agent Mesh always prefers zero-transfer dispatch; it provisions only when no existing-project host is eligible (or when the caller explicitly pins `targetServerId` or OS/arch/tag constraints that only a host without the repo satisfies).
   - `matchedRules` appends `"Provision repo (bundle)"` / `"Provision repo (clone)"` / `"Provision repo (auto)"` when `winner.requiresRepoProvision === true`.

---

## 4. End-to-End Provisioning Pipeline

Runs inside `dispatch.ts`'s serialized queue **only** after target selection, identity verification, live policy/blocklist re-check, and live load re-check succeed, and **before** `workspaces.create` (or paired atomically with `managed_directory` creation for Path A):

### 4.1 Source Inspection & `repoKey` Computation

1. Resolve the source repository on `sourceServerId ?? selfServerId` via live `projects.list()`:
   - Must match uniquely (`resolveTargetProject`) and have `kind === "git"`. Non-git directories fail closed with `REPO_SOURCE_NOT_FOUND`.
   - Note: if the source repo is on a remote peer (`sourceServerId !== selfServerId`), verify peer identity first and run the source inspection/bundling worker via that peer's verified handle.
2. Inspect source Git metadata:
   - Resolve target commit SHA (`git rev-parse --verify "${ref ?? "HEAD"}^{commit}"`).
   - Read `remote.origin.url` if present and **strip any credentials** (userinfo `https://user:token@host/path` → `https://host/path`; reject non-`https://`/`ssh://`/`git@` schemes for `"clone"`).
   - Compute deterministic safe `repoKey`: `<sanitized-slug>-<sha256(normalizedOriginOrSourceIdentity).slice(0, 12)>`.

### 4.2 Bundle Creation & Hybrid E2EE Transfer (`"bundle"` / `"auto"`)

1. **Incremental negotiation:** On the target host, query existing commit tips in the destination cache (`~/.paseo/plugins/agentmesh-v2/repo-cache/<repoKey>.git` for Path A, or existing matching `reposRoot/<repoName>` for Path B) via the target ephemeral worker (bounded list of up to 32 recent ref SHAs).
2. **Create commit-only bundle on source:**
   - If target reports known base commit(s) that exist locally as ancestors of `targetSha`, create an **incremental bundle**: `git bundle create <tmpBundle> ^<baseSha1> ... <targetSha>` (tagged with synthetic ref `refs/agentmesh/target`).
   - Otherwise create a full bundle for `<targetSha>`: `git bundle create <tmpBundle> <targetSha>` (or current branch ref).
   - Check bundle file size against `maxBundleBytes` (default `200 MiB`):
     - If `size > maxBundleBytes`: delete `<tmpBundle>` immediately. In `"auto"` mode, if a sanitized `origin` URL exists, switch to Section 4.3 (`"clone"`); otherwise fail closed with `REPO_BUNDLE_TOO_LARGE`.
3. **Transfer bundle to target:**
   - Reuse the `0.6.0` Hybrid E2EE Transfer engine (`transfer.ts`: Direct/Tailscale → ephemeral `cloudflared` Tunnel → Paseo Relay) into a temporary staging path under target's `~/.paseo/plugins/agentmesh-v2/inbox/.repo-staging/<transferId>.bundle` with full SHA-256 verification.
   - Always unlink source and target `.bundle` files in `finally`.

### 4.3 Direct Clone Path (`"clone"` / `"auto"` Fallback)

- Requires a valid, credential-stripped `origin` URL (`https://`, `ssh://`, or SCP-like `git@host:owner/repo.git`). If absent, fail closed with `REPO_PROVISION_FAILED`.
- Runs `git clone --bare` (Path A) or `git clone` / `git fetch` (Path B) on the target via the ephemeral worker with `GIT_TERMINAL_PROMPT=0` (never hangs waiting for interactive passwords; fails closed within timeout if auth is missing).

### 4.4 Target Landing Modes

#### Path A — Default (`registerAsProject: false`): Bare Cache + `managed_directory`
1. Target worker initializes or updates bare cache `~/.paseo/plugins/agentmesh-v2/repo-cache/<repoKey>.git`:
   - New cache: `git clone --bare <bundlePath> <cachePath>` (or `git clone --bare <sanitizedOrigin> <cachePath>`).
   - Existing cache: `git -C <cachePath> fetch --force <bundlePath> "refs/*:refs/agentmesh/incoming/*"` (or `git fetch origin`).
2. Persist `pending` receipt before workspace creation.
3. Call `target.workspaces.create({ source: { kind: "managed_directory" }, idempotencyKey, title })` → yields `$PASEO_HOME/workspaces/<workspaceId>` (`projectId: null`).
   - Fail closed with `PROJECTLESS_UNSUPPORTED` if target Paseo does not support/expose `managed_directory`.
4. Target worker checks out into the newly created `managed_directory` path (`workspace.directory`):
   - `git clone --local --no-checkout <cachePath> <workspaceDir>` (milliseconds, hardlinked objects)
   - `git -C <workspaceDir> checkout -B "agentmesh/${attemptSlug}" <targetSha>`
   - If sanitized `origin` URL exists, `git -C <workspaceDir> remote set-url origin <sanitizedOrigin>` (so `git fetch`/`git push` inside the agent work naturally, never pointing at the local cache path).
5. Launch agent via `workspace.agents.create(workspaceAgentOptions)` and verify visibility before persisting `confirmed` receipt.

#### Path B — Opt-In (`registerAsProject: true`): `reposRoot/<repoName>` + `worktree`
1. Determine target root: `targetHostPolicy.reposRoot` (if configured) else OS default (`~/repos` on darwin/linux, `C:\repo` on win32), validated against traversal and control characters.
2. Target path: `<reposRoot>/<sanitizedRepoName>`.
   - If `<targetPath>` exists: verify it is a Git repository whose normalized `origin` URL matches (or shares root commit with) source; if not, fail closed with **`REPO_PATH_CONFLICT`** without modifying it.
   - If `<targetPath>` does not exist: unpack bundle (`git clone <bundlePath> <targetPath>` + set sanitized `origin`) or `git clone <sanitizedOrigin> <targetPath>`.
   - Ensure `<targetSha>` is fetched into `<targetPath>`.
3. Persist `pending` receipt, then call `target.workspaces.create({ source: { kind: "worktree", cwd: targetPath, action: "branch-off", refName: targetSha }, idempotencyKey, title })` (or standard `worktree` from updated ref).
   - Paseo automatically registers `<targetPath>` in `projectRegistry` and creates an isolated worktree.
4. Launch agent via `workspace.agents.create(workspaceAgentOptions)` and persist `confirmed` receipt.

### 4.5 Cache Hygiene & Size Bound

- Bare caches live strictly under `~/.paseo/plugins/agentmesh-v2/repo-cache/`.
- Each cache entry records a lightweight `.agentmesh-meta.json` (`lastUsedAt`, `repoKey`, `repoName`, `approxBytes`).
- Enforce a default total cache soft cap (e.g., `2 GiB`, configurable later) with LRU eviction of unused bare caches before writing a new cache entry (never evicting an active transfer target).

---

## 5. Idempotency, Failover & UI Integration

- **Idempotency:** `computeDispatchDigest()` includes `provisionRepo` and `provisionOptions` **only** when `provisionRepo && provisionRepo !== "never"`, preserving 100% digest compatibility for existing receipts. Retrying the same `idempotencyKey` returns `reused: true` without re-bundling or re-transferring.
- **Failover (`mesh_failover_dispatch`):** `FailoverTaskSpec` carries optional `provisionRepo` and `provisionOptions`, enabling a `class_a` task to fail over onto a backup host that lacks a pre-existing checkout.
- **UI:**
  - `Machine Inspector → Config`: adds optional `Repos root` path input and `Auto-register provisioned repos` toggle per host (`routing.json`).
  - `QuickDispatchModal`: adds opt-in `Provision missing repo` selector (`Off | Bundle (E2EE) | Clone | Auto`) and `Register as permanent project` checkbox (visible only when provisioning is enabled), plus route preview badge `"Will transfer repo (bundle)"` / `"Will clone repo"` when the selected host has `requiresRepoProvision: true`.

---

## 6. Acceptance Criteria

- **RP-1 (Default unchanged):** Omitting `provisionRepo` (or `"never"`) preserves exact `0.6.0` behavior: missing-project hosts remain disqualified with `PROJECT_NOT_FOUND` and zero transfers occur.
- **RP-2 (Routing preference):** With `provisionRepo: "bundle"`, hosts without the project remain eligible (`requiresRepoProvision: true`), while hosts that already have the project and capacity always rank strictly higher.
- **RP-3 (Bundle E2EE transfer + zero project pollution):** Dispatching with `provisionRepo: "bundle"` (`registerAsProject: false`) to a host without the project transfers a commit-only bundle (including unpushed commits, excluding untracked `.env`), populates `~/.paseo/plugins/agentmesh-v2/repo-cache/<repoKey>.git`, checks out the exact commit into a Paseo `managed_directory` workspace (`projectId: null`), sets sanitized `origin` URL, launches the agent, and leaves `projects.list()` unchanged.
- **RP-4 (Incremental bundle reuse):** A second dispatch after one new commit transfers only an incremental bundle (`provisionStrategy: "bundle-incremental"`) and reuses the existing bare cache.
- **RP-5 (Size cap & `"auto"` fallback):** Bundles exceeding `maxBundleBytes` fail closed with `REPO_BUNDLE_TOO_LARGE` in `"bundle"` mode (deleting temp bundles), and fall back to credential-stripped `"clone"` in `"auto"` mode when a remote `origin` URL exists.
- **RP-6 (Opt-in `registerAsProject: true` & conflict protection):** Setting `registerAsProject: true` (via request or host policy) lands in `reposRoot/<repoName>` and opens a `worktree` workspace registered by Paseo; if an unrelated directory occupies that path, fails closed with `REPO_PATH_CONFLICT` without overwriting.
- **RP-7 (Security & guardrails):** `blocks.json`, `drain`, `reserved`, and identity verification block provisioning before any bundle transfer; embedded URL credentials never appear in `git remote -v`, receipts, RPCs, or logs; untracked files are never bundled.
- **RP-8 (Failover & UI):** `mesh_failover_dispatch` succeeds when failing over to a host needing provisioning; `QuickDispatchModal` and `Machine Inspector` expose provisioning controls in pure RN with zero DOM usage; `npm run typecheck`, `npm test`, and `npm run package:paseo` pass cleanly.
