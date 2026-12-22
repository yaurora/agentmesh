# An owner's machines, tasks and recovery

**2026-12-20 · Paseo-native direction ([ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md), [spec](../specs/paseo-native-mesh.md)).** Supersedes [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) and managed-etcd voter designs (`ADR-0015` on `spec/managed-raft`), and retires mandatory `google/agentmesh` Hub/Router startup blocking from [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md): no Hub, no `etcd`, and no fallback to terminals, prompts, or undocumented RPCs. Reuses Paseo's authenticated host trust with no extra owner-verification or pairing layers, retaining only AI-worker isolation and explicit per-repository `read` vs. `execute` receiver-authoritative authorization (revocation blocks retries and open sessions). Standalone single-task delegation requires no team ([ADR-0013](../adr/0013-mesh-product-boundary.md)). Respects Paseo `0.21.3` SDK boundaries (no credential export to auto-call `paseo.hosts.add()`, no `invokePluginRpc` on public `PaseoApi`, `projects.list()` returns `projectDisplayName` without `remote.origin.url`, `workspaces.create()` supports `directory`/`worktree` only, `PaseoAgentCreateOptions` uses top-level `cwd` and `config.provider` as `"provider/model"`). **Phase 1 (`PN-01`):** fixed & locally verified at `637eaa1` (`42` focused pass, `676` full pass / `11` skipped; new `PN-01.2`/`.3` checks not at `e814b7c`; `@live` pending). **Phases 2–3 (`PN-02`–`PN-04`, targets):** raw URL validation, Git-fingerprint repo registry ([proposed remote Git design](#proposed-target-scoped-remote-git-design-adr-0016--pn-02), not implemented), binding-only auto-clone, local-only remote promotion, global Member Library (`mcpServers` names only), `<repo>/.agentmesh/team.json`, runtime-enforced read-only Planner auto-tailoring, and unified idempotent dispatch (one worktree per attempt, zero silent downgrade).

**Design review against `d862527` (0.1.2), 2026-12-19.** The [product constraint](../product/prd.md#simplification-priority) is settled. The [implementation register](../specs/mesh/README.md#implementation-in-progress) records local changes as of 2026-12-20. *(Historical note: [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) briefly proposed fixed 2-of-3 physical `etcd v3` Raft for MS08 Class A failover with no deployment or live evidence, and was superseded by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) on 2026-12-20.)* [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) and [ADR-0013](../adr/0013-mesh-product-boundary.md) retain execution safety invariants and product scope. No finding here attributes the reported outage to an upstream defect.

## Start with failure

If the owner can reach a Paseo daemon from the phone but that daemon cannot verify its original router, the owner should still see the machines that daemon knows about and the last confirmed task state they may read. Show the time and source. An unavailable directory means “unknown”. A failed route means “cannot reach from here”. Neither means the computer is asleep or a running task stopped. Never send work through another channel to get around a failure.

| Observation | What the owner sees | What execution may do |
| --- | --- | --- |
| Selected daemon has no registration | No registration on this host. The phone may know different hosts. | No inferred identity or automatic reciprocal pairing. |
| Registration online, Mesh unavailable | Paseo reachable. Execution route unavailable. Show the failing stage if known. | No Mesh dispatch or remote project query through the host directory. |
| Directory read failed, authorized worker renewing | Presence unknown. Show independently confirmed task progress. | Continue under the existing valid lease. No migration based on presence. |
| Peers partitioned, AI provider reachable | Last confirmed checkpoint and current lease state. | Stop protected work at expiry. Reject late writes even if the process keeps computing. |
| Provider unreachable, authority reachable | Provider unavailable on this worker. | Apply task retry and placement policy. Do not reset identity or infer lost ownership. |
| Authority unavailable or checkpoint incomplete | State exactly which recovery prerequisite is missing. | Block replacement until all prerequisites hold. Never promote a cached copy. |

## What makes a router outage so expensive today

In [index.server.ts](../../packages/paseo-plugin/index.server.ts), status, peer discovery and the discovery tool all read the same `runtime.discoveryClient`. [bridge.ts](../../packages/paseo-plugin/server/bridge.ts) can return a legacy startup failure there. [machines.ts](../../packages/paseo-plugin/server/machines.ts) needs a bridge-backed store. [pairing.ts](../../packages/paseo-plugin/server/pairing.ts) already reads `paseo.hosts.list()`, but filters it to the plugin's registration records. A new pairing offer depends on a discovered MCP service. This couples the owner's view of a problem to the channel being diagnosed.

[legacy-node.ts](../../packages/mesh-core/src/client/legacy-node.ts) maps a failed startup without a confirmed router to `UNREACHABLE`. [local-enrollment.ts](../../packages/mesh-core/src/client/local-enrollment.ts) reduces multiple probe failures to false. The same message can cover a lookup, TLS, advertisement or startup failure. An unavailable discovery response alone cannot distinguish them. Another retry delay cannot resolve that ambiguity.

## Proposed module map

These are responsibilities within the existing packages. They require no new daemon or database. Keep the current [module IDs and traceability](../specs/mesh/README.md).

| Responsibility | Authoritative input and output | Consolidate or remove when proved |
| --- | --- | --- |
| Presence and diagnostics (MS01, MS02, MS04, MS10) | Selected daemon supplies registered hosts and status. Mesh supplies separate transport and enrollment facts. The view includes source and freshness. | Remove the bridge-ready prerequisite for showing registered hosts. Remove online guesses from link history and log text. Keep diagnostics local to each failing layer. |
| Identity and consent (MS02, MS03) | Receiver binds an introduced installation to the authenticated peer and enforces current per-project rights. Registration and labels never grant execution. | One receiver decision for admission, revocation and re-entry. Retire duplicate reads of legacy links after migration parity. Preserve evidence of removal. |
| Execution (MS05, MS06, MS09) | The caller supplies the task and placement constraints under [ADR-0017](../adr/0017-mesh-only-plugin.md). Receiver checks the project, provider, machine, operation ID and active attempt before starting a native agent. Return an attempt handle and exact revision evidence. | Use the same dispatch for single and team tasks. Keep role selection out of the launch path. Do not rebuild Paseo chat, terminal or provider management. |
| Checkpoints and ownership (MS07, MS08) | One logical authority commits the current epoch and lease. Independent holders confirm a restorable checkpoint. Only a current attempt can advance protected state. | Reuse the kernel, bundle transfer, receipts and fences. Drop parallel retry or takeover decisions from views and team state. |
| Owner interaction (MS10) | Phone reads the selected daemon's authorized snapshots and submits explicit actions. It can close after submission. | Open Machines directly. Use Tasks for existing execution work. No forwarding loop in the app, extra dashboard or new setup wizard. |

### First implementation boundary

**Implemented locally after 0.1.2.** [The handler](../../packages/paseo-plugin/server/machines.ts) calls `paseo.hosts.list()` on the current request. The new `mesh.paseo-hosts` RPC accepts only an empty object. It returns a snapshot timestamp, the total count and up to 128 rows with a display key derived from the registration ID, a conservative label or generated name, and the reported status. No caller-supplied target or previously captured client participates. This slice intentionally leaves all registrations unassociated with Mesh peers.

[The directory](../../packages/paseo-plugin/client/paseo-hosts.tsx) reads on Machines, refreshes every ten seconds while active and supports manual refresh. The cache key includes the selected host. A read error or suspended query hides prior rows. The existing Mesh error remains visible. These changes do not repair the underlying router, change task visibility or provide a new execution transport.

Read the selected daemon's directory from the server handler's existing Paseo context. It must work before the Mesh store exists. Return only the observation time, count and rows containing a local display key, safe display name and reported state. Exclude connection strings, arbitrary metadata, raw errors, paths and host credentials. Resolve any association with an admitted machine on the server using verified identity evidence. Never join by label. With no evidence show only a distinct registration, subject to local visibility policy. Drop stale rows on scope change or removal.

Keep `mesh_discover_peers`, placement and dispatch restricted to verified services. Do not merge directory entries into their results. Keep the last authorized task snapshot separate from the directory. When switching daemon, project or viewer, clear protected data before fetching again. When a read fails, expire its freshness and withhold anything whose authorization cannot be revalidated. Use separate error states for host list, Mesh route, authorization, checkpoint and authority. Report which operation will retry and which requires a decision. Never suggest changing trust to restore connectivity.

### Integrated execution boundary

The [receiver](../../packages/mesh-core/src/mcp/access.ts) uses one caller-specific decision across inspection, placement and execution. A local project inventory is never itself a remote grant. A settings reload binds a fresh replica to current access. Before replay, authenticated removal evidence applies to introduced peers. An owner clearing a removal still needs a fresh introduction and explicit new grants. The local core operation is not yet an end-to-end rejoin UI.

The [coordinator](../../packages/mesh-core/src/tasks/coordinator.ts) and [A2A client](../../packages/mesh-core/src/a2a/delegation.ts) persist the operation before submitting it. A2A card lookup precedes the submission boundary. A failed lookup can retry. MCP status can recover a lost handle. A definitive A2A refusal remains denied on replay. An external A2A service that never returned its task ID after a lost response may require investigation. Never invent that ID. Persist the result and sequence before waking the lead. Expose an unconfirmed wake-up without delivering the same result again.

The [lease window](../../packages/mesh-core/src/anchor/lease-window.ts) takes the earlier of signed expiry and a local elapsed-time bound. A later valid renewal can advance a still-live lease. The stop path retains fenced attempts until the native host confirms closure. Cumulative state survives only where the owning store is durable. A live timer or the in-memory stop queue is not proof of recovery across process death.

## Transport decision

**Start with independent visibility. Keep the authenticated execution path during evaluation.** This removes the router dependency from one important interaction without adding a second writer. Evaluate one execution path per task. Do not ship two competing retry loops.

| Candidate | What it simplifies | Remaining cost and decision |
| --- | --- | --- |
| Keep all visibility behind Mesh | No migration | The owner loses diagnostics during the exact failure being investigated. Reject for presence. |
| Paseo directory plus existing protected execution | Removes Mesh readiness from presence. Retains current receiver checks and non-Paseo targets. | Still requires a working route to dispatch. First reversible change. |
| Paseo daemon routes for all of an owner's Paseo work | Could retire local node acquisition, Hub/Router profiles and custom address recovery for that path. | Requires verified receiver policy, durable idempotent dispatch, checkpoint transport, fenced writes, independent recovery and a disposition for non-Paseo workers. Undecided. |

### What Connected Hosts already provides

[Paseo Connected Hosts](https://paseo.sh/zh-CN/docs/server/connected-hosts) documents daemon-managed links, identity pinning, bounded retries, remote workspaces, agent sessions and durable agent subscriptions. The [plugin reference](https://paseo.sh/zh-CN/docs/reference/plugins#connected-hosts) distinguishes the app list from the selected daemon's directory. Reuse this path for the next **isolated execution evaluation**, beyond the initial read-only UI change.

- The phone can select a daemon directly. That origin needs its own registration for each target. A routed session cannot chain to a third daemon. If a laptop is to take over for a NAS, it needs an independent direct route, current rights and valid authority. A reverse route is never implied.
- Use registration IDs for management and pinned server IDs for routing. Do not automatically accept changed identity. The caller's rights and the physical link's rights intersect. This does not establish project access or a current task lease. Target plugin hooks run at the target.
- Evaluate native workspace receipts before implementing another deduplication store. Persist the intended target, operation key and task attempt before sending. Reuse the key only for the same operation on the same target. A request ID correlates a call. Never turn an unknown outcome into a new attempt on another host without reconciliation and fencing.
- Distinguish persistent agent subscriptions from a live SDK observation. [SDK recovery](https://paseo.sh/zh-CN/docs/reference/sdk#clienthosts) does not promise replay of every call or missed event. If observation ends, check the original server and agent IDs, reconcile the current state and restore observation when authorized. A missed notification alone never starts a replacement.

A successful workspace creation cannot authorize an agent launch. The installed 0.21.3 public `PaseoApi` exposes host-scoped actions but no general remote plugin RPC in its declaration. Do not transport control messages via terminals, prompts or private RPCs. A replacement must demonstrate the receiver can reject a stale or unauthorized attempt **before** effects. If it cannot, keep the protected transport. Replacing it would require amending ADR-0002, ADR-0003 and ADR-0012. [ADR-0011](../adr/0011-hub-free-paseo-collaboration.md) remains rejected. Its app-forwarding dependency is absent from the daemon experiment.

### Proposed target-scoped remote Git design (ADR-0016 / PN-02)

*Design recommendation only — **not implemented**, with no change to product requirements (`ADR-0016`/`PN-02` invariants and auto-clone target remain intact) and zero new key tier, Hub, listener, or private APIs.*

Paseo `0.21.3` separates two distinct invocation paths that must not be conflated:

- **App-selected host `B` → `B`'s own plugin server (`useRpc` / `server.handle`):** Per [Paseo Plugins](https://paseo.sh/docs/reference/plugins) (host picker RPC), selecting `B` routes client RPCs directly to `B`'s plugin server, where `B` is the local `self` of that surface. This is the documented, recommended path for target-scoped Git operations (**proposed design, not implemented**).
- **Daemon `A` → `B` via `paseo.hosts.client(B)`:** Per [Paseo Connected Hosts](https://paseo.sh/docs/server/connected-hosts), public `PaseoApi` lacks general remote plugin RPC (`invokePluginRpc`), `remote.origin.url` in `projects.list()`, and remote Git clone. `REMOTE_GIT_ENTRY_UNAVAILABLE` covers headless daemon-`A` → `B` cold inspect/clone as well as an absent target endpoint or plugin on App-selected `B`. Never auto-forward from `A` or silently execute Git on `A`.

**Proposed target-scoped `inspect` / `prepare` / `status` contract (on App-selected `B`):**

1. **Explicit owner action (no implicit clone from grant):** the owner selects `B` and the repository and explicitly invokes `prepare` or `delegate`; granting `read` or `execute` never triggers a clone implicitly.
2. **Self-identity & receiver-local grant check:** `B` verifies its own authenticated `self` against the expected target `serverId` and checks `B`'s current receiver-local `read`/`execute` grants before any inspection or clone.
3. **Local resolution only:** `B` resolves raw validated URL (`validateGitRemoteUrl`), node-local `defaultCloneRoot` paths, and native Git/SSH credentials locally on `B` — zero agent commands and zero secret inputs over RPC.
4. **Honest match states:** only inspected matching repositories bind (`unique` → `"bound"`, `>=2` → `"ambiguous"`); uninspected or unreadable nodes stay `"unknown"`, never `"missing"`.
5. **Durable atomic admission & separate receipts:** serialize writes per repository on `B` and admit atomically by stable `operationId` + canonical request `digest`, recording **acceptance** and **completion** receipts separately.
6. **Recovery, revocation & binding-only clone:** recover lost replies by re-fetching `status` with `B` selected; apply receiver revocation before any replay or side effect; refuse replay of mismatched, revoked, or consumed operations; on kill/restart or failure, remove **only** an empty newly created directory. **Clone binds only** — create only one isolated worktree at dispatch, never during clone.

| Operation | Required Grant on `B` | Request Fields *(no raw paths, commands, or secrets)* | Redacted Result |
| :--- | :--- | :--- | :--- |
| `inspect` | `read` | `expectedServerId`, `repoId` | `repoId`, `status` (`bound \| missing \| ambiguous \| unknown \| error`), `branch?`, `observedAt`, `errorCode?` |
| `prepare` | `read` + `execute` | `expectedServerId`, `repoId`, `operationId`, `intent` (`bind` / `clone`) | `operationId`, `digest` *(server-computed on `B` over `targetServerId` + `repoId` + verified local source/remote URL + `intent`)*, `receipt` (`accepted \| completed \| refused`), `status`, `branch?`, `errorCode?` |
| `status` | `read` | `expectedServerId`, `repoId` or `operationId` | `operationId?`, `digest?`, `receipt` (`accepted \| completed \| refused \| unknown`), `status`, `branch?`, `observedAt`, `errorCode?` |

If `B`'s target endpoint or plugin is absent, fail closed with `REMOTE_GIT_ENTRY_UNAVAILABLE` even when `B` is App-selected — never fall back to `A` or infer `missing`. **Block `grant` and `prepare` if the host cannot establish owner-only access — never infer owner-only access from RPC metadata.** Agents have zero access to grant or `prepare` operations.

**Phone-off & headless boundary:** once `B` durably accepts an operation, closing the phone or App does not interrupt `B` (reconcile later by re-fetching `status` with `B` selected). **New headless cold dispatch** from daemon `A` to an unprepared/uncloned daemon `B` remains unsupported on `0.21.3` (`REMOTE_GIT_ENTRY_UNAVAILABLE`).

**Mechanism vs. product decisions (`workspace.create.before` probe & boundaries — proposal, not implemented):**

- **Primary path first:** App-selected `B`'s own plugin RPC (`inspect`/`prepare`/`status` via host picker `useRpc`/`server.handle`) plus a durable background job on `B` runs first, before supported normal workspace creation.
- **No production clone in waiting hook & no new generic daemon Git RPC:** [Paseo Plugins](https://paseo.sh/docs/reference/plugins) enforces a **30 s** waiting-hook timeout; never run production `git clone` inside `workspace.create.before`, and do not add a generic remote daemon Git RPC.
- **Optional headless path — ready-only workspace creation:** permitted **only** for real workspace creation once `B` is already ready for a **preapproved specific operation/attempt** on `B`. Reject arbitrary remote inputs; treat `metadata` as a reference only (never permission, a control channel, or an agent launch). Cached success bypasses the hook and is **never** authorization for subsequent effects. Issue a fresh `idempotencyKey` **only** after a **definite refusal + reconciled absence + `B` confirmed ready + a new grant**; reconcile **unknown outcomes** first and never blindly retry.
- **Trust & path-exposure honesty:** neither `server.handle` context nor `workspace.create.before` (`context: ["paseo", "signal"]`) exposes caller identity or proves owner-vs-agent distinction. Because the native routed response exposes `B`'s checkout directory (`first.directory`), **do not claim zero path exposure**; never copy `B`'s path into synced peer state, and **block** if path disclosure is unacceptable.
- **Production gates:** receiver-side authorization, binding plus validated raw `origin` and revision checks, zero credential leaks and controlled path disclosure, durable acceptance/completion receipts, revocation and crash/restart handling, and live multi-machine evidence.

## The owner's topology

A MacBook and a sleeping Windows desktop are potential workers. A Linux NAS running Docker around the clock is a good candidate to hold one checkpoint copy and host an authority participant. It need not run a model. Neither the NAS nor a public Git host is an installation requirement. Existing Tailscale or Cloudflare reachability may carry an approved route. Neither establishes membership. No new public listener, tunnel or hosted subscription is assumed.

*(Historical — Superseded by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) on 2026-12-20: no `etcd` cluster is approved for deployment.)* Previously, [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) proposed a fixed three-voter `etcd v3` Raft cohort over Tailscale mTLS across MacBook, Windows desktop, and Linux NAS (no phone, tunnel, or second container counting as a voter). The active fail-closed invariants remain unchanged: no timeout triggers self-election, protected work stops at lease expiry without authority, and automatic Class A takeover stays blocked whenever exclusive authority, restore-eligible independent data, a verified route, an eligible executor, or elapsed lease grace is missing. Advertise takeover readiness per task based on actual placement and current evidence. Keep the [movable authority target](../specs/mesh/08-failover-rejoin.md).

### Local Class A implementation

> **Historical `etcd` harness (2026-12-20):** [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) (`etcd v3` three-voter Raft) was superseded by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md). The notes below describe the historical local integration only; no `etcd` cluster is approved for deployment.

A managed task has one durable Raft decision record. The [adapter](../../packages/mesh-anchor/src/raft.ts) validates the cluster, the responding member and the pinned three-member roster. Linearizable reads and conditional writes use decimal string revisions. Each new or extended lease publishes its protection key and state together. The successor needs both the original deadline plus grace and an expired quorum-side key. A conditional failure with the previous revision still protected can wait. A lost response cannot be treated as a refusal or retried as a different decision.

The [checkpoint relay](../../packages/mesh-anchor/src/raft-relay.ts) carries a digest and revision only. The receiver uses its own authenticated Anchor connection, restores and checks the Git bundle, then commits the signed receipt. The replacement checks scope, remaining budget, route, eligibility and unresolved effects before committing one private continuation. The durable decision survives the issuer returning. A completed original candidate enters verification without publishing an accepted ref.

The [local runbook](../runbooks/raft-local.md) covers three real etcd processes with test credentials and simulated Mesh routes. The standalone binding, relay and bounded successor poll are opt-in integration interfaces. The ordinary Paseo worker does not yet provision them, select a surviving route or mint a new native worker lease from a Raft decision. Do not bypass its signed lease checks. Automatic production execution, multiple successive failures and independent review of a successor candidate remain open.

### A task with no Git remote

1. Bind the local repository identity and permitted scope. Stage commits in an isolated attempt. Capture the authorized task brief, base, head, dependencies and required artifacts. A branch name or a chat transcript alone is insufficient.
2. Replicate a Git bundle with required bases and checked artifacts using [MS07](../specs/mesh/07-checkpoints-replication.md). A second physical failure domain must restore and verify the complete checkpoint independently. Show work after the last confirmed checkpoint as at risk.
3. When renewal fails, the old worker stops at lease expiry even if it can still reach the model. Before resuming automatically, require a trusted route, valid exclusive authority, a verified recoverable checkpoint and an eligible authorized worker. Fence the old epoch, then issue one successor lease. The returning attempt cannot overwrite the successor.
4. For external effects, require the exact approval, durable operation identity and receiver enforcement. Reconcile unknown results before replay. Preserve divergent private candidates for review. Never auto-merge or publish on takeover.

## Migration and deletion order

1. **Read only.** Compare the selected daemon's directory with the existing view using fixtures and an authorized physical rehearsal. Prove visibility during a failed bridge and zero new service access. Back out by dropping the new projection. No state migration.
2. **One admission decision.** Compare current decisions in [machines](../../packages/mesh-core/src/mcp/machines.ts), [links](../../packages/mesh-core/src/mcp/links.ts) and [access](../../packages/mesh-core/src/mcp/access.ts) per receiver and project. Deny ambiguous matches. Preserve explicit denials, removals, identity pins and the narrowest grants. Verify revoke while asleep, rejoin and reinstall. Only then retire redundant readers. Rollback cannot revive revoked access.
3. **One dispatch and recovery owner.** Test duplicate delivery, lost receipts and a disconnected writer with a live provider. Drain or reconcile old attempts before switching. Reuse the same operation ID. An unknown outcome blocks a second start. Retain the last compatible reader and recovery data.
4. **Remove a transport only after equivalence.** Compare fresh install, upgrades, manual interventions, processes required, physical failover and maintenance burden. If removal loses consent, headless support or safe recovery, retain the smallest working path. Retire only unused code after rollback rehearsal. Leave user profiles, grants and external services untouched.

## Reproducible evidence

Run `node --test scripts/probe-paseo-directory.mjs` with Paseo CLI and project client 0.21.3. The [non-shipping probe](../../scripts/probe-paseo-directory.mjs) uses two temporary loopback homes with relay disabled. Only the target loads a disposable guard plugin. Across client and daemon restarts four same-key directory workspace creates return one target ID. A different key creates a second workspace. The target records the workspace hook. An inert ACP provider exits during initialization before the guard records an agent hook. A changed agent request under the same key is rejected after restart. No real model runs. This establishes neither successful launch deduplication nor a receiving authorization gate. The declared hook inputs also lack a verified source and lease.

Run `node --test scripts/probe-paseo-git.mjs` with Paseo CLI and project client 0.21.3 (`1/1 pass`, `9.9 s`, same-Mac disposable loopback `A` → `B`, mechanism proof only — no production clone or live multi-machine evidence). Genuine routed `workspaces.create` used `source: { kind: "worktree", action: "branch-off", baseBranch: "main" }`, `metadata: { repoId, attempt }`, and **no `cwd`, `projectId`, or `agent`**: absent plugin rejected with zero workspaces; wrong `repoId` denied before clone (`FIXTURE_DENIED`); after a `PREPARING` refusal and setting `ready` on `B`, retrying the **same `idempotencyKey`** still replayed `PREPARING` without running the hook or cloning (proving **no same-key resume or polling via `create`**); a separately preapproved **fresh key** reached the hook (fixture cloned a fixed local bare seed and supplied its own `cwd` to create one verified linked worktree), and replaying that key returned the same workspace **bypassing the hook**. Hook keys were `event: ["request"]`, `context: ["paseo", "signal"]` (**no caller identity**), and the routed response **exposed `B`'s target checkout path**.

Reproduce the focused continuity checks from the repository root after `npm ci --ignore-scripts` (Bash or Zsh).

```sh
npm run build
node --test --test-name-pattern='Git bundle transfers|MS07-07:|still-running offline writer|watchdog takeover restores|unreachable Anchor prevents|managed Class A loses both original|managed Class A restarts fenced|Class B expiry|managed Class A checks quorum' packages/mesh-core/dist/test/{anchor-worker,transfer,anchor-checkpoint,tasks,anchor}.test.js
```

Check that all nine selected tests ran and passed. Existing local tests in `packages/mesh-core/test` cover bundle transport (`transfer`), independent restoration (`anchor-checkpoint`), offline writers (`tasks`), lease loss, majority and replay (`anchor-worker`), and Class B expiry (`anchor`). [HandoffVotes](../../packages/mesh-core/src/anchor/handoff-votes.ts) uses fixed local directories. These checks prove neither network consensus nor physical recovery.

**Open evidence.** Plugin-handler permissions, phone host visibility, Tailscale/relay roaming, real sleep and wake, Windows and Linux interoperability, a surviving physical quorum and two-machine execution remain unverified. See the [acceptance matrix](../specs/acceptance.md#owner-workflow-review). No production connection bug is marked resolved by this study.
