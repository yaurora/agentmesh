# ADR-0016 — Paseo-native mesh discovery, Git-fingerprint repositories, and agent teams

**Accepted · 2026-12-20 · Phase 1 (`PN-01`): fixed and locally verified at `637eaa1` (`42` focused pass; `676` full pass / `11` skipped; new `PN-01.2`/`PN-01.3` checks not at `e814b7c`; `@live` pending). Phases 2–3 (`PN-02`–`PN-04`): target specs ([proposed remote Git design](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02), not implemented).**

Supersedes [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3`) and any managed-etcd voter architecture (such as `ADR-0015` on `spec/managed-raft`), and retires mandatory `google/agentmesh` Hub/Router startup blocking from [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md). Aligns [ADR-0008](0008-persistent-agent-teams.md) and [ADR-0009](0009-app-introduced-machines.md) with Paseo-native trust and discovery while preserving [ADR-0010](0010-machine-native-providers.md) (machine-native providers) and [ADR-0013](0013-mesh-product-boundary.md) (distributed execution scope).

## Context

Earlier iterations layered three heavy dependencies on top of Paseo for an owner's own machines:

1. Mandatory `google/agentmesh` Hub/Router startup blocking before nodes could discover peers or accept work.
2. Consensus quorum infrastructure (`etcd v3` over Tailscale mTLS in [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md), and managed-etcd voter variants such as `ADR-0015` on `spec/managed-raft`).
3. Extra owner-identity verification, manual pairing ceremonies, and parallel trust tiers alongside Paseo's existing authenticated host connections.

Those layers block plugin usability, add operational overhead, and duplicate trust that Paseo already establishes when an owner connects their own machines.

## Decision

### 1. Hard Product Boundary (Non-Negotiable)

Agent Mesh reuses Paseo's own authenticated connection and trust for the owner's machines. Never introduce extra owner-identity verification, manual pairing ceremonies, or extra trust tiers on top of Paseo.

Retain only two security boundaries:

- **AI-worker isolation:** agents never receive admin or sync keys.
- **Explicit per-repository node authorization (`read` vs. `execute`):** only owner-authorized nodes may inspect (`read`), clone, or run tasks (`execute`) for a repository. `execute` requires `read` and is granted separately; revoking `read` clears `execute`, and restoring `read` never restores `execute`. The **receiving host** rechecks its local authoritative grant before every side effect (including retries and `send` on existing sessions); stale synced copies on the sender never bypass revocation.
- **Preserved product scope:** standalone single-task delegation requires no team or `.agentmesh/team.json` ([ADR-0013](0013-mesh-product-boundary.md)), and non-Paseo `acp://`/`a2a://` workers remain a separate non-Paseo scope.

### 2. No Hub, No `etcd`, No Unapproved Fallbacks (Phase 1 baseline at `e814b7c`)

This decision supersedes [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3`) and any managed-etcd voter architecture (such as `ADR-0015` on `spec/managed-raft`), and retires mandatory `google/agentmesh` Hub/Router startup blocking from [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) for Paseo-native discovery and collaboration.

Primary discovery, live remote capability inspection, and remote execution run natively on Paseo Connected Hosts (`paseo.hosts.list()` / `paseo.hosts.observe()` + `paseo.hosts.client(serverId)`) plus the Paseo App multi-host registry, with lightweight Ed25519 peer sync only when needed. No Hub, no `etcd`, and no fallback to terminals, prompts, or undocumented RPCs. Daemon-observed status, `enabled`, and capabilities are never overridden by App foreground visibility; background dispatch always rechecks the originating daemon's direct link.

**Default transport clarification · 2026-12-22.** Paseo Native is the primary route. Clean installs use the owner’s existing Paseo directory on Windows, Linux, Docker and macOS. Even automatic provisioning of a Google node couples basic discovery to unrelated downloads, credentials, storage and ports. Skip that startup entirely. Google AgentMesh remains a selectable integration for its own peers and services. Preserve explicit configurations on upgrade, never infer consent from a directory, and never fall back between networks on failure. Keep Google errors local to that integration. This supersedes the default private-network bootstrap in ADR-0012 for Paseo hosts.

**Automatic App discovery · 2026-12-22.** A single selected plugin screen subscribes to the [Paseo App host directory](https://paseo.sh/docs/reference/plugins#discover-hosts-and-target-another-host) via `useHosts()`. The host picker selects one installation, so registration from mounted plugin views misses other connections. For online App-only rows, borrow the existing `getPaseoClient(serverId)` API for read-only capability checks. Keep these observations in the App. Never export connection material, create daemon registrations or promote a foreground connection to MCP or background execution authority.

### 3. Git-Fingerprint Repository Registry (Phase 2 target; App-selected `B` proposed, daemon-`A` → `B` blocked)

- Raw remote URLs MUST pass strict validation (credential-free `https://`, `ssh://`, or SCP-like `[user@]host:path`; reject `http://`, `git://`, `file://`, `ext::`, passwords/tokens, queries, `..`/`%2e%2e`, backslashes, control chars, leading `-`) **before** computing the lowercase `host/owner/repo` fingerprint, saving `cloneUrl`, or invoking Git.
- Users can add a validated Git URL or reference an existing local Git folder, explicitly authorize `read` and `execute` per node, and view a Node × Directory mapping across machines.
- Missing repositories on authorized nodes are auto-cloned **to bind only** (never creating a worktree during clone) via explicit owner action on [App-selected `B` (`useRpc`/`server.handle`)](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02) (proposed, not implemented; no implicit clone from grant, zero new key tier/Hub/listener/private APIs); headless daemon-`A` → `B` (`hosts.client(B)`) remote auto-match and cold clone remain **blocked** (`REMOTE_GIT_ENTRY_UNAVAILABLE`) and show `unknown`, never `missing`, auto-forwarding, or originator-side Git.
- Local-only folders without a Git remote are bound as local-only with an editable Git remote field reserved; once filled and validated, the plugin initializes/attaches `origin` (failing closed on conflicting `origin`) and promotes to standard Git-managed sync.

### 4. Global Member Library, `.agentmesh/team.json`, and `paseo-agent-team`-Style Collaboration (Phase 3 target)

- **Global Member Library:** reusable member definitions storing `name`, `avatar`, `description`, `provider`/`model`/`mode`/`effort`, role workflow prompt, `skills`, `MCP` (**server names only**, resolved locally on the target host into `PaseoAgentCreateOptions.config.mcpServers`), and `plugins`.
- **Project team definition (optional):** persisted in `<repo>/.agentmesh/team.json` as the primary cross-machine sync mechanism via Git; single-task delegation works without any team file.
- **Runtime-enforced read-only Planner Agent:** launched via `paseo.agents.create` only when the target provider/mode enforces read-only at runtime (refusing launch otherwise, never relying on prompts alone), using `outputSchema`, a JSON example prompt, and a fence-tolerant JSON extraction fallback to tailor each member's `ownedFolders` and instructions.
- **Unified idempotent delegation:** persists intent and checks receipts before creating **one** isolated worktree per attempt; reuses sessions by `(taskId, attemptId, memberId)` (never solely `role=<name>`); passes exact `provider`, `model`, `modeId`, `thinkingOptionId`, `systemPrompt`, and resolved `mcpServers` with zero silent downgrade.

### 5. Honest Paseo `0.21.3` SDK Boundaries

Design strictly within installed Paseo `0.21.3` capabilities:

1. Plugins cannot export daemon passwords or relay keys to auto-call `paseo.hosts.add()`. App-only hosts aggregate while the Paseo App is open; headless, phone-off cross-host execution requires one-time linking in Paseo Connected Hosts.
2. Public `PaseoApi` does not expose `invokePluginRpc`.
3. `paseo.projects.list()` returns `projectDisplayName` / `projectRootPath` / `projectKind` without `remote.origin.url`, and `paseo.workspaces.create()` supports `directory`/`worktree` only — see the [proposed target-scoped remote Git design](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02) and [loopback hook probe](../architecture/owner-workflow.md#reproducible-evidence).
4. Public `PaseoAgentCreateOptions` (`@getpaseo/client` `dist/index.d.ts:183–210`) uses top-level `cwd`, `config.provider` as a single `"provider/model"` string (no `config.model` or `config.cwd`), and `config.mcpServers` as a `Record<string, McpServerConfig>` map (never a string array) requiring provider `mcpServers` support.

## Implementation Scope

- **Phase 1 (`PN-01` — fixed & locally verified at `637eaa1`: `42` focused pass, `676` full pass / `11` skipped; `@live` pending):** non-blocking Paseo-native node discovery and live remote capability inspection with restrictive whole-row daemon selection, App-never-overrides-daemon (`"App connected · Background route unavailable"`), unified `inspectCapabilities` with one shared `5_000 ms` total remote deadline, single-call late `remote.dispose()`, and `query.isPaused` fail-closed hide (new `PN-01.2`/`.3` checks passed at `637eaa1`, not `e814b7c`).
- **Phase 2 (`PN-02` — target, not yet implemented or live-verified; App-selected `B` proposed, daemon-`A` → `B` blocked on `0.21.3`):** raw URL validation, Git-fingerprint repository registry, separate `read`/`execute` receiver authorization, Node × Directory mapping, binding-only auto-clone, and local-only remote promotion.
- **Phase 3 (`PN-03`–`PN-04` — target, not yet implemented or live-verified):** reusable global Member Library, `<repo>/.agentmesh/team.json` Git sync, runtime-enforced read-only Planner Agent auto-tailoring, unified idempotent dispatch with target-host MCP resolution and zero silent downgrade, and sync/error boundaries.

## Consequences

- Startup and node discovery no longer depend on running or reaching a `google/agentmesh` Hub/Router or an `etcd v3` voter quorum.
- Owners manage machines once inside Paseo without duplicate pairing ceremonies, while AI-worker isolation and explicit per-repository node authorization remain mandatory.
- Cross-host headless execution depends explicitly on one-time linking in Paseo Connected Hosts because Paseo `0.21.3` forbids plugins from exporting daemon passwords or relay keys or calling `invokePluginRpc`.
- Historical decisions and bodies in [ADR-0014](0014-fixed-raft-quorum-for-class-a-failover.md) and [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) remain preserved as context rather than deleted.
