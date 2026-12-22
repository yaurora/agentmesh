# Product acceptance and behavior specifications

**Mesh boundary.** [ADR-0017](../adr/0017-mesh-only-plugin.md) retires Agent Team across plugin transports. [ADR-0013](../adr/0013-mesh-product-boundary.md) governs the [PRD](../product/prd.md) and linked scenarios. Directly delegate an authorized task to an eligible peer without SpecWeft, a project standard or a persistent team. Inspect the attempt, tested revision and results. Missing required execution evidence must block a successful verdict. A passing check alone makes no claim about coverage of a changed requirement.

**Scope: the entire [PRD](../product/prd.md) and its linked product specifications.** This is the acceptance contract, not a test report. The [Gherkin features](bdd/) define Given/When/Then examples. The [discovery bindings](../../test/acceptance/discovery.mjs) cover simulated PL-02. The [Pulse Mesh bindings](../../test/acceptance/pulse-mesh.mjs) cover the seven SDK examples tagged `@paseo` in [pulse-mesh.feature](bdd/pulse-mesh.feature). Parsing a feature, compiling its examples or passing an unrelated test does not verify behavior.

Run `npm run acceptance -- PL-02:core PL-02:paseo` for the discovery harness. The runner expands all features and writes `dist/acceptance.json` with a separate result per example and evidence environment. It records the source revision (including a dirty marker), a SHA-256 of the harness inputs and compiled core, platform, Node and SDK versions, date and observations. The OS names in the core examples are synthetic provider labels, not live platform tests. The Paseo harness uses the SDK host, public peers RPC and discovery tool; it is not an app transport trial.

Run `npm run acceptance -- UI-01:paseo UI-02:paseo UI-07:paseo UI-08:paseo` for the executable UI subset. It uses the bundled plugin entry, simulated host registrations and React renderer. It checks sidebar entry, both navigation layouts, Explorer registration, both machine inspection layouts and entry to rename. These nine examples exercise the local plugin. The separate `@visual` observations require a human, including checks of writes, event history and approval effects against the appropriate authoritative record.

A selector is a criterion, optionally followed by a colon and evidence tag. All requested rows must be present and pass. Unknown selectors, unbound steps, blocked, failed, stale and missing evidence fail the requested gate. Results are recomputed, never imported from prior runs. `npm run acceptance -- PL-02` also requires real platforms. Without selectors the inventory gate requests every row (even deferred examples); it is intentionally incomplete, not the v1 release decision.

See the [implementation gap analysis at 0d319bc](../architecture/implementation-gaps.md) for code and test references, missing integrations and outstanding evidence by criterion. It does not change these requirements.

## Reviewing a change

Apply the [project workflow](../../AGENTS.md#requirements-and-branch-completion) to each proposed revision.

- Trace each new or revised requirement and decision from the [PRD](../product/prd.md#maintaining-the-requirements) to its acceptance criteria, affected domain specs and [architecture](../architecture/design.md#architecture-review-before-merge). Resolve contradictions and identify superseded decisions.
- Record the branch, revision, applicable checks and architecture verdict. Keep test results and approval separate. If approval is missing, ask the owner when the branch is ready. If architecture conflicts remain, identify the conflict and retain the branch.
- For tested, approved and compatible work, confirm inclusion on `origin/main` and cleanup of merged task branches and worktrees. Explicitly remind the owner about anything outstanding and explain what is needed to finish.

## Owner workflow review

The [local integration register](mesh/README.md#implementation-in-progress) distinguishes regression tests from physical acceptance. Re-run `npm run typecheck`, `npm test` and the [isolated daemon probe](../architecture/owner-workflow.md#reproducible-evidence) separately. The integrated 0.1.3 release requires the [main-only publication checks](../architecture/design.md#standalone-packaging), including clean installation and upgrade from the previous public build. These checks leave physical takeover and iPhone recovery unverified.

[Product priority](../product/prd.md#simplification-priority) · [Design and evidence](../architecture/owner-workflow.md) · [Module map](mesh/README.md). Use these review scenarios alongside the existing module cases. They do not change BDD counts or claim release coverage.

| Check | Observable pass condition | Evidence still needed |
| --- | --- | --- |
| Visibility during outage (MS02, MS03, MS04, MS10) | With a known host, make Mesh unavailable. On the iPhone distinguish Paseo status, stale task data and unavailable execution. A single registration gives no reverse trust. Unenrolled and revoked identities cannot access projects or start work. | The direct SDK loopback covered direction and restart. Seam 2 verifies the handler, both layouts, host switching, failure and peer isolation. Physical phone and live denied access remain open. |
| Background work (MS05, MS06, MS10) | Close the phone app after one authorized submission. Drop the response, reopen and retry. Find the same task and one execution on the intended provider. No duplicate worker or manual repair. | Loopback covers workspace keys and refused launch conflicts. Local harnesses cover lost replies, stream replacement and fresh client projections. A successful native launch, physical phone return and host loss remain open. |
| Peer partition (MS07, MS08, MS09) | Keep the model reachable while cutting worker access to authority. Stop protected work at expiry. With all four prerequisites, one successor restores the last confirmed checkpoint automatically. Reject old writes and prevent duplicate external effects on rejoin. | Real separate machines and independent outcome receipts. Repeat with the provider unavailable but the route healthy to distinguish failures. |
| No remote repository (MS06, MS07) | Restore the exact authorized revision, task brief and artifacts on another physical device without the producer disk or a Git hosting account. Missing base or evidence blocks takeover. | Independent physical restore, including a corrupt or incomplete bundle. |
| Insufficient survivors (MS08, MS10) | Put one worker to sleep, then lose the original owner or authority host. Whenever exclusive authority, restore-eligible data/executor, verified route, or elapsed grace is missing, block automatic takeover fail closed and stop protected work at lease expiry. Identify the missing condition. Resume only when all return. *([ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) `etcd v3` voters were superseded by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md).)* | Live multi-host failover trial without `etcd`, including a sleeping worker, loss of the authority host, and a stale return. Single-task delegation remains independent of teams. |
| Operational cost (MS01, MS04, MS10) | Compare the same installation, upgrade, roam, shutdown and recovery journeys before and after. Record required processes, manual actions, recurring costs and lost capabilities. A simplification must remove a concrete burden without widening access. | Actual before/after observations, including restoration of the previous build with no revoked grant restored. |

Use disposable projects and pre-authorized test hosts. Record source and installed revisions, physical failure domains, failure injected, last confirmed checkpoint, active epochs, accepted writes and required human actions. Omit secrets. Never label a route test as completed task recovery.

## How to decide a result

1. Select the exact build, deployment track and criterion below. Find its `@ID` in the linked feature. `@FR-*`, `@J*`, `@NFR-*`, `@NG-*` and `@M*` refer to the PRD. Story numbers in the final table are local to each linked specification. The detailed source requirements and linked acceptance checklists still apply; examples do not narrow them.
2. Record one result per scenario, example row, required environment and evidence type. Where a step lists alternative failures, inject each separately with the other inputs valid. For a refusal, observe both the reason and absence of the prohibited effect. A missing observer is **untested**, not proof of zero effects.
3. Record criterion and scenario name, example, revision and artifact digest, host and SDK versions, platform, topology, preconditions, observed outcome, redacted evidence reference, reviewer and date. Use synthetic secrets only. Keep private paths, credentials, transcripts and raw host identifiers out of shared evidence. Verify effects from the receiving host or authoritative service, not just the caller's UI.
4. **Pass** only when every required observation is current and matches. A contradiction is **failed**; an unmet prerequisite is **blocked**; missing evidence is **untested**; changed inputs make affected evidence **stale**. Record each gap even alongside failures. No averaging, inferred passes or automatic publication. A correct refusal passes the negative case only, never the matching success case.

### Evidence and applicability

- `@core` = Seam 1, public core contracts with an in-memory host and deterministic failures. `@paseo` = Seam 2, installed SDK contract with simulated installations and public UI/RPC actions. Multiple evidence tags require separate results, not a choice. Record simulated and live verdicts separately.
- `@desktop` = two fresh Macs in one desktop app; `@phone` = independent phone introduction with no pre-established membership. For HF-01 one cycle means the **first** discovery/registration pass after both installations are online, from its start through its first completed refresh. Record the cycle, elapsed time and configured timeout. A timeout or needing another pass or a second open screen fails the gate. The HF track permits no node, hub, manual network changes or native pairing. Record TM-07 with its own prerequisites; repeat introduction only on phone.
- `@visual` = human review on wide and compact layouts, both themes, larger text, keyboard and touch where applicable. Check the [ten review areas](mesh-team-redesign.md#acceptance-criteria) in discovery-only and authorized team contexts. `@platform` = real supported daemon environments (macOS, Linux, Windows; standalone and container where supported), including real Windows ACLs. UI targets are Desktop, Web, iOS and Android. For latency record the sample count, load, platform and nearest-rank p95; do not discard slow opens.
- `@nat` = independent networks, not two machines on one LAN. `@external` = actual approved isolated integration with the named counterpart, not a simulated success. `@pairing` = separate direct Tailscale and E2EE relay trials. `@three-host` = separately authorized live continuity trial with isolation and succession enforcement where required. No experiment authorizes production effects or broader access.
- Use a clean test repository with a known immutable base and disposable worktrees. For credential checks seed distinct synthetic daemon passwords, API and bearer tokens, Biscuits, pairing links, relay keys, private keys and provider credentials. For approval tests change one bound field per trial. Keep the other inputs valid.
- `@legacy` applies only to versions shipping the old consent flow. `@target` distinguishes an unmet target from a weaker implementation. `@deferred` is v2 only. Preserve historical evidence under its actual version; do not require a retired control in the native-provider flow. The Google and app routes are distinct contracts, never automatic substitutes. ADR-0009's Google notification path cannot rescue isolated runtimes in ADR-0011 (now retired and superseded by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md)).

## Acceptance criteria

### Platform, discovery and security — [platform.feature](bdd/platform.feature)

| ID | PRD | Required observable result |
| --- | --- | --- |
| PL-01 | FR-1.1, FR-1.2 | Core operations work without host imports or a running daemon; unsupported optional adapter operations are unavailable. |
| PL-02 | J1, FR-1.3, FR-7.1 | All three OSes agree on verified identity and exact filters for MCP, A2A, ACP, inference and egress. Empty, starting and failed differ; a failed refresh exposes zero cached peers and no alternate execution. |
| PL-03 | J2, FR-2.1, FR-2.2 | Both enrolled hosts orchestrate through authenticated MCP across NATs; unauthorized probes expose nothing. Include third-party MCP separately. |
| PL-04 | J3, FR-3.1, FR-3.2, FR-3.3 | A2A 1.0 card, submission, decisions, SSE, polling, termination and artifacts work in both external directions. |
| PL-05 | J2, FR-4.1, FR-4.2, FR-4.3, FR-4.4, FR-7.3 | Return the handle before completion, retain one correlation through restart, queue one wakeup per current event and never repeat a resolved prompt. |
| PL-06 | FR-5.1 | Interactive capabilities obey policy; history opens inject nothing. p95 below 250 ms and every hook below 30 s. Optional raw MCP needs an unwrapped launch and the node's owner-only socket. |
| PL-07 | FR-5.3 | All UI surfaces reflect the selected host, permissions and stale state; zero client boundary violations. Legacy consent and new app membership are tested separately. |
| PL-08 | FR-5.4, FR-5.5 | A clean standalone package runs on supported Paseo starting at 0.21.3. Compare the running source revision, package version and artifact digest against the candidate on install and reload; missing provenance is unknown, not a match. A headless task can start and stop without an open UI; archive only on request. |
| PA-07 | FR-5.5, PO-10 | A push to `main` automatically runs verification and publishes its current tip on success. Feature branches, tags and the distribution branch cannot trigger publication. In separate disposable Paseo homes, install from the GitHub default branch and upgrade from its preceding release. Preview and decline, verify the prior running build, then approve the reviewed commit. Verify one `agentmesh` identity, unchanged settings and grant, matching source, version and digest on activation, and no newer offer on recheck. Reject changed packages or distribution bases and skip superseded sources before publishing. An unverified upgrade remains unknown. |
| PL-09 | J4, FR-6.1, FR-6.2, FR-6.3, FR-6.4, FR-6.5, FR-7.3 | Native access defaults off. Both authorized routes pin exactly one host, reject stale replacements and revoke independently of membership. |
| PL-10 | FR-7.2, FR-7.3, FR-7.4 | Enforce peer, operation, scope, policy, TTL and revocation. Record task-wide stopping separately from per-operation expiry. |
| PL-11 | FR-7.5, FR-8.1, FR-8.2 | Doctor distinguishes each setup failure (including each external profile binding and token-recovery eligibility check without exposing private paths or secrets) from a valid empty catalog; generated YAML contains correct targets and no secrets or egress grants. An eligible stopped follower or verified dedicated LaunchAgent host [restores a missing local bearer](mesh/01-runtime.md) at startup without a Settings action or taking over the LaunchAgent job. A failed write or unverified binding exposes zero peers. A bad first address cannot block a valid second answer. Distinguish an unconfirmed hub or router from an advertised router with an unready node. Both retry automatically. |

### Hub-free app transport (Superseded / Retired by ADR-0012)

[Hub-free scenarios](bdd/hub-free.feature)

**Superseded / Retired by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md) · 2026-12-17.** [ADR-0011](../adr/0011-hub-free-paseo-collaboration.md) was rejected because closing the Paseo app/laptop halts delivery and app-only transport excludes non-Paseo headless/Linux/GPU machines. The 2026-12-17 live HF-01 lab trial (`test/paseo/hf01/` at `b35fade65f06eca6`, Paseo Desktop `0.21.3`: remote Mac A over Paseo E2EE relay with trial screen open; local Mac B with trial screen never opened) passed Cycle 1 in `1,271 ms` and Cycle 2 (Mac B plugin reload) in `1,522 ms`, while reconnect, route replacement, `0.21.5`, and mobile remained untested. The spike implementation (`envelope.ts`, `receiver.ts` durable deduplication, `machines.ts` removal tombstones) is preserved on local branch `archive/hub-free-spike` for selective reuse in Plane 2. The `HF-01`–`HF-10` rows below remain for historical traceability of `bdd/hub-free.feature`.

| ID | Pass condition |
| --- | --- |
| HF-01 | Both real installations prove their own identity in one cycle with one screen open, including reconnect, reload and connection replacement. No second trust decision. |
| HF-02 | Offline, unavailable plugin, incompatible protocol, isolated runtime, identity mismatch and denial yield actionable diagnostics, not a worker or fallback. |
| HF-03 | Both sides verify fresh bound identities. Ambiguous, changed, partial or replayed proofs create no active pair or data disclosure. |
| HF-04 | A receiver rejects altered messages, disallowed scope, stale approval and missing authority before side effects. |
| HF-05 | One approved task completes on B while the app is closed; after two syncs A has one attempt and the verified Git head, with user checkouts unchanged. |
| HF-06 | Work within an existing grant survives disconnect; unavailable decisions wait. Reconnect cannot release revoked queued work. |
| HF-07 | Concurrent delivery, lost replies and restart reuse the same attempt. Changed content conflicts and uncertain launch stays unresolved. |
| HF-08 | Removal precedes pending traffic and survives a stale app reconnect. Disconnect alone never revokes membership. |
| HF-09 | Registry, messages, diagnostics and audit expose no canary credentials or local paths; the audit attributes each decision. |
| HF-10 | App identities cannot impersonate Google peers, inherit grants, rewrite signed history or reroute existing work. |

### Delivery Anchor and autonomous failover (ADR-0012 — Phase 1 live-verified; Phase 2 `#82`–`#84` target)

*Target gates under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md). Phase 1 (`16` Anchor tools) is live two-Mac S1–S7 verified at `44a2300` ([Step 1D evidence](../architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17)); Phase 2 (#82–#84, 19 Anchor tools) is implemented locally. Live two-Mac and visual checks are pending. Phase 3 gates remain open.*

- **Phase 1 — Delivery Anchor & Stock `google/agentmesh` `v0.4.0` Compatibility (live-verified `44a2300`):**
  - Always-On Delivery Anchor co-located with `agentmesh-one` persists authoritative Goal/Run/Task/Attempt state, monotonic fencing epochs, and heartbeat leases across worker/app restarts (`S6`).
  - Stock `v0.4.0` compatibility mode (`X-Peer-Id` + Anchor-signed lease/epoch tokens + durable `(sender, requestId)` deduplication) operates without `patches/agentmesh-node-peer-binding.patch` (`S1`).
  - Off-device Git milestone refs (`refs/agentmesh/<run>/<task>/<attempt>`) and `<512 KiB` SHA-256 artifact chunks survive worker disconnect below upstream `#1091`'s 1 MiB ceiling (`S2`, `S3`), with Class A failover and Class B pre-approval/anti-replay guardrails verified (`S3`–`S5`).
- **Phase 2 — Autonomous Verification, Bounded Repair & Cockpit UI (`#82`–`#84`, implemented locally, live verification pending):**
  - **Step 2A (`#82`):** Anchor expands from `16` to `19` MCP tools (`anchor_claim_verification`, `anchor_submit_verdict`, `anchor_list_workers`); `LeaseToken.role` (`execution | verification`) fences execution vs. verification leases; Watchdog expires `verifying` leases; D2 `prefer_different_peer` selects `verifierPeerId !== producerPeerId` when another eligible peer is online (or annotates `same_peer_fresh_worktree` on sole-worker fallback; optional `strict_different_peer`); D3 enforces `maxRepairRounds = 2` independently of `maxAttempts = 3` (capped at `(maxRepairRounds + 1) * maxAttempts` within `maxWallClockMs`); and `anchor_resolve_escalation` handles all 5 escalation kinds (`budget_exhausted`, `business_ambiguity`, `policy_conflict`, `class_b_approval`, `result_review`).
  - **Step 2B (`#83`):** Paseo Bridge runs D1 `hybrid` isolated-worktree verification (`argv` commands with `shell: false` and Git hooks disabled, plus optional independent agent review; `command_only`/`agent_only` supported) and exposes Cockpit evidence/worker RPCs.
  - **Step 2C (`#84`):** The optional integration follows FR-11 (Machines, Tasks, Settings and Mesh tasks in Explorer), `{ goalId, escalationId }` notification deep links, 5-kind exception inbox actions, and `settings.tsx` Anchor configuration / local identity inspection across desktop and compact layouts.
- **Phase 3 — Multi-Node Admission & Class B `egress://` Hardening (target, not yet implemented):**
  - Class B mutations (PRs, merges, deploys) enforce Anchor epoch, short-lived attenuated Biscuit credentials, and `egress://` policy end-to-end; non-Paseo `acp://` headless workers and `a2a://` experts join the owner's mesh alongside Paseo app-introduced hosts.

### First-use zero-terminal onboarding & P0-first gates (Target)

*Target criteria for [PRD FR-8.3](../product/prd.md#fr-8-setup-config-generation--diagnostics), [ADR-0012 addendum](../adr/0012-delivery-anchor-and-autonomous-failover.md#addendum-default-temporary-first-use-network-2026-12-18), and the [revised roadmap](../product/prd.md#revised-p0-first-delivery-roadmap-target), keeping the 58-criterion BDD inventory unchanged. Distinguish target behavior from observed runs: current sole-Anchor outage blocks authoritative takeover, a separate stock four-peer loopback lab probe saw a pre-attached second router and Anchor survive producer + `agentmesh-one` loss in Epoch 2 followed sequentially after completion by HTTP `502` on a pinned read when closing the only Anchor and its node (no full-host live proof), `44a2300` Step 1D verified an independent Anchor across worker crashes, and `50257321781` verified Git preview startup.*

- P0 (Single-host/loopback baseline, observed `2026-12-18`, legacy `google/agentmesh`-node track): Verified SDK boundaries, digest-pinned node acquisition, loopback bootstrap/join, and signed V2/error gates, keeping no-paid-service, no-mandated-provider, and no-public-network bounds intact. Does not block Paseo-native [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md), and [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md) `etcd v3` is superseded. In the `2026-12-18` [four-peer loopback experiment](../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target), a peer restored Milestone 2 from its own disk after the sole Anchor stopped. The receipt grants no authority. Physical host loss remains untested.
- P1–P3 (Automated single-host proof, target — local macOS `arm64` `0.21.3` empty-profile self-start passed in [design.md §4.7](../architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target), local signing-key rotation recovery passed in isolation. Physical address change plus rotation, remote pairing, other platforms, and full `P0`/two-Mac gates open, `3fd2627` preview external): Verifies seeded catalog-only policy, install-only automatic ordinary-computer local private network start, no LAN IP pinning, `MS04-07` authenticated missed-rotation continuity, external-default isolation (no replacement of existing trust records or network substitution), lease-expiry stops without grace-period execution, ownership + process start-identity checks on uninstall, five separated trust checks, cross-host Class B records, third-party outage diagnostics across five Cockpit tabs, ADR-0009 relationship-only pairing, and first task completion.
- P4 (Real two-Mac clean-machine gate): Two clean Macs starting with only Paseo installed require the user solely to install the plugin and complete automatic first-use setup plus 2-node safe progress bounds under surprise creator/host loss, `MS04-07` missed-rotation recovery, stale-host overwrite rejection, third-party diagnostics, reboot/roaming/update/rollback survival, and owned-only uninstall without manual setup or recovery.
- V2–V7 / P6 (Post-P4 live verification): Executes live Step 2D scenarios and rollout after P0–P4 while keeping ADR-0012 continuity, epochs/leases, and simulated vs. live evidence boundaries intact.
- Decisive whole-host loss gate (Separate — required to claim decentralized survivability, zero ordering dependency relative to P4 or V2–V7; no `etcd` or Hub mandate after [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) superseded [ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md)): Simultaneously kill one physical host running creator, control, original router, original Anchor, and milestone store. Surviving peers holding exclusive authority, restore-eligible cross-domain `recoverable` data (verified via independent restoration without original disk), an eligible executor, a verified route, and elapsed lease grace continue Class A automatically from the last confirmed milestone without user reconfiguration, reject returning stale-owner overwrites, block takeover whenever any prerequisite is missing, and keep cross-host Class B effects fenced.

### Paseo Native Mesh (ADR-0016, ADR-0017, PN-01..PN-04)

[ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md) and [paseo-native-mesh.md](paseo-native-mesh.md#6-acceptance-criteria-matrix-pn-011pn-044) define the Paseo-native specification (`PN-01`..`PN-04`), superseding mandatory Hub/Router startup blocking and `etcd` (`ADR-0014` / `spec/managed-raft` `ADR-0015`). `PN-01` is fixed and locally verified at `637eaa1` (`42` focused pass; `676` full pass / `11` skipped; new `PN-01.2`/`PN-01.3` checks passed at `637eaa1`, not `e814b7c`; `@live` multi-machine pending). `PN-02`..`PN-04` are approved targets (see [proposed remote Git design](../architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02) and [loopback hook probe](../architecture/owner-workflow.md#reproducible-evidence)). Under [ADR-0017](../adr/0017-mesh-only-plugin.md) PN-03.1–3 and the earlier plugin team strategy are retired. Only standalone dispatch remains in PN-03.

**PN-01 startup gate.** [Default startup tests](../../test/paseo/native-startup.test.mjs) exercise Windows, Linux and macOS host paths, occupied bridge ports, invalid leftover Google state, disabled integration, directory failures, empty results, discovery-only agent tools and compact/wide screens. The clean Paseo installation and reload must create no Google token, private network or runtime. Check upgrade separately with existing explicit settings. Include a non-root Linux container. Keep real Windows and multi-machine acceptance separate from simulated platform checks.

### Modular target acceptance outside the executable BDD inventory (`MS01`–`MS10`)

*69 observable `positive` and `negative` acceptance cases (`MS01-01`..`MS10-07`) live in [the modular spec map](mesh/README.md) outside the executable BDD inventory (`bdd/*.feature` unchanged, and legacy package tests do not prove `MS` contracts). Pre-authorized offline local candidate work (`MS08-05`, `MS10-07`) and whole-host loss takeover (`MS08-01`) remain unimplemented targets. ([ADR-0014](../adr/0014-fixed-raft-quorum-for-class-a-failover.md)'s fixed 2-of-3 `etcd v3` cohort is historical and superseded by [ADR-0016](../adr/0016-paseo-native-mesh-and-agent-teams.md).)*

- [01-runtime.md](mesh/01-runtime.md) (`MS01-01`..`MS01-06`): Trusted release install, pre-enrollment runtime health (`503` `/readyz` allowed pre-enrollment), durable identity, ownership + process start-identity stop, update/rollback continuity.
- [02-discovery-enrollment.md](mesh/02-discovery-enrollment.md) (`MS02-01`..`MS02-06`): Pre-mesh Paseo hosts vs. authenticated catalog discovery, pre-bootstrap restrictive policy seeding, separated publish/consume/target grants, automatic ordinary-PC private network, authenticated rotation recovery, single-use invites.
- [03-pairing-access.md](mesh/03-pairing-access.md) (`MS03-01`..`MS03-08`): Five separate checks (enrollment, ADR-0009 relation, explicit project access, separate execution consent blocking unconsented launches, Class B consent), pre-replay revocation quarantine, no client-header spoofing or ADR-0006 shortcut.
- [04-connections.md](mesh/04-connections.md) (`MS04-01`..`MS04-07`): P2P/NAT relay, roaming without dropping tasks, CP vs. `/mesh/` router split, backup routers with complete evidence, zero-router `503` vs. sole-Anchor `502`, CP outage TTL bounds, address-loss + missed-rotation recovery (`MS04-07`).
- [05-capabilities-placement.md](mesh/05-capabilities-placement.md) (`MS05-01`..`MS05-06`): Filtered ranking, freshness, pinned vs. auto placement, native providers, receiving-side recheck.
- [06-project-execution.md](mesh/06-project-execution.md) (`MS06-01`..`MS06-07`): Durable team and repo remote binding, Goal/Run/Task/Attempt/Session hierarchy, pinned plan, worktree isolation, dispatch dedup & changed-payload conflict rejection.
- [07-checkpoints-replication.md](mesh/07-checkpoints-replication.md) (`MS07-01`..`MS07-07`): Signed causal records, pre-export secret filter, hook-disabled bundle closures, `<512 KiB` multi-chunk transfer, 5 durability states (`saved`, `synced`, `recoverable`, `verified`, `delivered`), independent cross-domain restoration receipt (`MS07-07`).
- [08-failover-rejoin.md](mesh/08-failover-rejoin.md) (`MS08-01`..`MS08-08`): Movable logical authority, strict lease-expiry stop (grace delays reassignment only), planned offline candidate branch & rejoin review, whole-host loss, stale return fence, post-completion sole-Anchor `502` control.
- [09-verification-delivery.md](mesh/09-verification-delivery.md) (`MS09-01`..`MS09-07`): Independent pinned verification, bounded repair, review-gated pre-promotion pause, 5 escalations, cross-host Class B intent + receiver/`egress://` fencing (`egress://` target), unknown-result reconciliation blocking auto-replay and blind retry (`MS09-07`).
- [10-cockpit.md](mesh/10-cockpit.md) (`MS10-01`..`MS10-07`): FR-11 navigation across wide/compact layouts, plain status/reason/next action, zero secrets, app close/reopen, `1`/`2`/`3+` expectations, dual-candidate review.

### Pulse Mesh

[Final canvas](../design/README.md) · [User journeys J5–J7 and FR-11](../product/prd.md#fr-11--pulse-mesh) · [BDD cases](bdd/pulse-mesh.feature)

UI-02 covers Mesh tasks in Paseo Explorer. UI-03 and UI-04 (project standards and drafting) and SD-03 through SD-07 (publication, incidents, knowledge and outcomes) are retired under [ADR-0013](../adr/0013-mesh-product-boundary.md). Their IDs remain reserved. Isolated integration, current checks and holds on unresolved writes remain execution safeguards.

**Mandatory design gate.** For each affected criterion, identify the approved frame, compare the rendered wide and compact layouts, and exercise the interaction through its result. Record the evidence and any differences. A mismatch fails that criterion. Missing evidence leaves it unverified. Either outcome blocks acceptance of the affected UI, even when automated checks pass. Resolve differences in the implementation unless the product owner explicitly approves a revised design. Keep the approved canvas and related requirements in sync.

For #55, record the target UI observations below in addition to the existing release checks. Each row requires the scenarios tagged with its ID. SDK tests do not satisfy human visual review. Use both sizes and both themes, including long labels, focus, text scaling, touch and reduced motion. A design preview provides no runtime evidence.

| ID | PRD | Required observable result |
| --- | --- | --- |
| UI-01 | J5, FR-11.1 | One entry. Native opens Machines by default and also offers Settings. A ready execution network adds Tasks after Machines. No Overview or Teams tab and no duplicate host header. Optional project binding starts with no grants. Blockers open the right attempt. |
| UI-02 | J5, FR-11.2 | Exactly one Mesh tasks panel in Explorer. Show only the authorized workspace and project. Keep native files, diff and chat. Opening tasks never scans or drafts repository documents. |
| UI-05 | J6, FR-11.3 | Select a map node in Machines, inspect its exact server ID, route and ready providers, then expand a provider for reported modes and models. No roster or grant changes. |
| UI-06 | J6, FR-11.3 | Authorized task inspection preserves the selected attempt across layouts. Disable stale actions and remove revoked evidence on reconnect. |
| UI-07 | J7, FR-10.1, FR-11.4 | Distinguish daemon and foreground routes with text and lines. Disabled and unreachable rows have no active route. For optional Google peers retain the discovery pulse, connection controls, skills and links to project access. |
| UI-08 | J7, FR-11.4 | Edit, cancel and restore a personal friendly name. Preserve the reported name, verified identity, permissions and routing, including with duplicate labels. |
| UI-09 | FR-5.3, FR-11.5 | Show Notifications, collapsed Advanced and About Agent Mesh. No global executor, project permissions or tool prompts. Invalid edits preserve saved values and grants. |

**Mesh-only plugin · 2026-12-22.** The [Native tests](../../test/paseo/mesh-only.test.mjs) cover four hosts, route selection, device aliases, provider details, the absence of team APIs and preservation of existing files. [Placement tests](../../test/paseo/placement.test.mjs) reject roster-dependent and multi-assignment requests. The SDK scenarios distinguish Native and optional execution navigation in both layouts. Local Web checks used four isolated daemons on one Mac. Light and dark wide and compact layouts showed the selected machine, one daemon route and two App routes. This is partial UI-01/05/07/08 evidence. Compact Settings and Run checks showed the saved daemon count independently of the App count. UI-02/06/09, full theme coverage and native mobile devices still require human visual review. #55 and the physical multi-host gate remain open.

**UI-01 / UI-07 local evidence.** [Seam 2 presence tests](../../test/paseo/presence.test.mjs) exercise the bundled RPC and wide/compact React renderers. Check direct entry to Machines, independent refresh, removal of stale rows after failed reads, the selected source, the first 128 of 129 registrations, distinct sanitized read and validation failures, and a reachable Paseo registration with no Mesh route. The approved map and inspector retain their controls. The read-only directory follows them in the Machines scroll view. The executable UI-01, UI-02, UI-07 and UI-08 scenarios cover navigation, Explorer, discovery and names. UI-05, UI-06 and UI-09 have no new design changes. Physical device visual acceptance remains open.

**Project access revision · local evidence.** The [Git binding tests](../../test/paseo/projects.test.mjs) exercise real temporary repositories and a local substitute for the HTTPS source. The [project and machine UI tests](../../test/paseo/machines.test.mjs) exercise UI-01 and UI-07 on wide and compact layouts, including separate grants and no implicit shares. [Machine admission](../../packages/mesh-core/test/machines.test.ts), [member placement](../../packages/mesh-core/test/teams.test.ts) and [worker hooks](../../test/paseo/tasks.test.mjs) cover TM-06. [Roster](../../test/paseo/teams-persistence.test.mjs), [workspace](../../test/paseo/workspace.test.mjs), [live](../../test/paseo/live.test.mjs) and [settings](../../test/paseo/settings.test.mjs) cover the related UI-02, UI-05, UI-06 and UI-09 paths. UI-08 keeps its existing rename coverage. React Native Web previews with fixture data were compared with the approved project, add and access frames at 1360×860 and 390×844. This evidence excludes real provider sessions, live multi-host activity and physical Paseo visual sign-off (#55).

### Persistent teams

**Historical for the Paseo plugin.** ADR-0017 retires organizational acceptance criteria. Retain core evidence and standalone access, capability and execution safeguards.

[Team scenarios](bdd/teams.feature)

| ID | PRD | Pass condition |
| --- | --- | --- |
| TM-01 | FR-10.2 | Only scoped capabilities are advertised; reconnect refreshes readiness and stale facts cannot qualify a worker. |
| TM-02 | FR-10.3, FR-9.7 | A team survives restarts across projects without leaking memory. Edits preserve pinned runs, concurrent conflicts and import history; migration grants no new rights. |
| TM-03 | FR-10.4, FR-9.1 | Placement ranks eligible hosts, honors pins and limits, rechecks before launch and reuses exactly one current session per task. |
| TM-04 | FR-10.5, FR-7.2 | Normalize and bind the intended origin; reject ambiguous assignment until resolved. Project instructions can only narrow authority. |
| TM-05 | FR-10.5 | Interrupted transfers resume. Only verified declared outputs land in the reserved ref or run store; no partial publication or unauthorized path read. |
| TM-06 | FR-10.6, FR-7.3 | Require independent receiver consent and verified unattended execution within task and member constraints. Reject interactive or unknown modes. Unexpected tool prompts block without escalation. Record actual settings and unknown usage honestly. |
| TM-07 | FR-10.1, FR-10.4, FR-10.5 | Verify node-backed registry and notification paths separately, including removal and rejection of a false claimant. #55 needs desktop task and bundle return plus independent phone introduction. |

### Continuity and operations — [continuity.feature](bdd/continuity.feature) · [operations.feature](bdd/operations.feature)

CT-01 through CT-10 match redesign AC1 through AC10, not the independently numbered coordination checks.

| ID | PRD | Pass condition |
| --- | --- | --- |
| CT-01 | FR-9.1 | One goal yields an editable plan with reasons, prerequisites, constraints and gaps before execution. |
| CT-02 | FR-9.1 | An inadmissible branch starts nothing; independently authorized work proceeds. |
| CT-03 | FR-9.1 | A changed target starts once only after required review and fresh admission. |
| CT-04 | FR-9.2 | Without original chat, identify verified off-host work, missing interval and next step. Unsafe copies confer no authority. |
| CT-05 | FR-9.2 | A partition never creates a second writer. Proven isolation and one-time confirmation enable one replacement and one accepted result. |
| CT-06 | FR-9.3 | A replacement lead retains workers, questions and history but receives no inherited approvals. |
| CT-07 | FR-9.3 | Only a proven exclusive successor with reconciled claims advances the run. A stale coordinator cannot commit. |
| CT-08 | FR-9.4 | Dependencies follow accepted revisions; changed evidence reopens only affected checks. Uncertain external writes cannot repeat. |
| CT-09 | FR-9.4, FR-9.5 | Both layouts agree on traceable owners, costs, evidence and gaps. Only current complete evidence verifies the result, never a release. |
| CT-10 | FR-9.7 | Isolated replicas retain both signed changes and the same conflict after restart, skew and replay, with zero dispatch or ownership changes. Scope and removal remain enforced. |
| CT-11 | FR-9.6 | Competing participating writers cannot duplicate a claim or charge across restart. Independent work and unmanaged observation remain distinct. |
| OP-01 | FR-9.5, FR-5.3 | One authorized graph preserves selection, attempt history, leaf counts and report freshness. Hidden work contributes no data or counts. |
| OP-02 | FR-9.2 | Only an independently verified durable copy is portable; failed capture preserves the prior copy. Expiration removes recoverability. |
| OP-03 | FR-9.2, FR-9.3 | Both original and approved replacement recovery restore the exact tree once. Uncertain retirement, unresolved effects and stale confirmation block recovery. |
| OP-04 | FR-9.6 | All eight coordination checks apply: enforce scope and resources, review resolutions, preserve edits, recheck integration, protect restricted details and report actual enforcement. |

### Distributed execution — [delivery.feature](bdd/delivery.feature)

| ID | PRD §2 and FR-9 | Pass condition |
| --- | --- | --- |
| SD-01 | Task placement | Preview caller-supplied work without side effects. Enforce capacity, limits, dependency order and renewed approval for changes. |
| SD-02 | Independent verification | Required cells remain distinct. Invalid provenance cannot pass; only authorized bounded repairs consume allowance. Fresh verdicts are reproducible. |

### Release and non-functional gates — [release.feature](bdd/release.feature)

| ID | Scope | Required evidence |
| --- | --- | --- |
| RL-01 | M0 / #3 | Complete [both transport rounds and live Paseo steps](../runbooks/m0.md) on separate NATs. A synthetic result or shared LAN does not suffice. |
| RL-02 | M1 | PL-01–PL-05, PL-08 and installed-package delegation, denied permission, queued wakeups and external A2A. |
| RL-03 | M2 | PL-06, PL-07, PL-09, PL-11 and independent human desktop, web and mobile reviews. A relay pass is not direct pairing evidence. |
| RL-04 | M3 | PL-04, PL-05, PL-10 and streamed-task, diff, permission, reconnect and credential checks. Keep [#17](../architecture/design.md#two-mac-release-checks-for-17) distinct from later work. |
| RL-05 | M4 / v2 | Actual bidirectional Orca and Paseo A2A and MCP interoperability, not a v1 prerequisite. |
| RL-06 | §6 non-goals in listed order, NG-1–NG-5 | No custom network control plane, live file mirroring, host patches, outside-owner collaboration or v1 Orca dependency. |

PRD §5: **resilience** → PL-05, HF-05–HF-07, CT-05, OP-03; **latency** → PL-06; **observability** → PL-10, HF-09, OP-04; **portability** → PL-02, PL-07, PL-08, PL-11, RL-03. PRD §8 risks map to PL-04/05 (stream repair), RL-01/PL-03 (built-in versus plugin endpoint), RL-01/PL-10 (identity versus credential). Open questions are not evidence.

For post-release acceptance retain [#40](mesh-team-redesign.md#continuity-checks) as a live three-host test of CT-01–CT-10 with worker, lead and coordinator loss recorded separately. For #55 require both seams, two real Macs with pinned and automatic members and verified bundle return, plus a separate fresh phone introduction. `HF-01`–`HF-10` are retired/superseded by [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md); upcoming Phase 1–3 Delivery Anchor and autonomous failover gates will be tracked alongside these preserved gates. No substitution between these gates or automatic publication on success.

## Story traceability

Each number or inclusive range below refers to the source's numbered user stories. Its mapped criteria and their feature scenarios are required together. The source's more detailed acceptance checks remain binding.

| Source | Story numbers → acceptance IDs |
| --- | --- |
| [Persistent teams](agent-teams.md) | 1–3 → TM-07, HF-01, HF-02, HF-03, HF-08; 4–5 → TM-01, TM-03; 6–9 → TM-02, TM-06; 10–13 → TM-03; 14–15 → TM-04, TM-03; 16–17 → TM-05; 18 → TM-04; 19–20 → TM-06, CT-09; 21–22 → TM-02; 23 → UI-08; 24 → UI-07; 25 → UI-05; 26 → UI-06 |
| [Redesign](mesh-team-redesign.md) | 1–5 → CT-01, SD-01; 6 → CT-02; 7–9 → CT-09, OP-01; 10–11 → CT-04, OP-02; 12–13 → CT-02, CT-05; 14 → CT-06; 15 → CT-07; 16 → CT-08; 17 → CT-09; 18 → UI-01; 19 → UI-09 |
| [Live graph](live-agent-team-graph.md) | 1–10 → OP-01, TM-03, TM-06; 11–17 → OP-01, PL-05; 18 → OP-01, OP-03; 19–21 → OP-01, RL-03 |
| [Interrupted recovery](interrupted-task-recovery.md) | 1 → PL-05, HF-05; 2–8 → OP-02, CT-04; 9–14 → OP-03, CT-05; 15–20 → OP-03, CT-08; 21–22 → OP-02, OP-03; 23 → OP-01; 24 → OP-02 |
| [Coordination](cross-session-coordination.md) | 1–10 → OP-04; 11–16 → OP-04, SD-01; 17–21 → CT-11, OP-04; 22–23 → CT-05, OP-03; 24–26 → CT-08, OP-04; 27–29 → OP-04 |
| [Distributed state](distributed-team-state.md) | 1–10 → CT-10; 11–12 → CT-10, HF-08; 13–15 → CT-10 |
| [Planning](sdlc-planning-and-staffing.md) | 1–8 → SD-01, CT-01; 9–10 → SD-01, OP-04; 11–13 → SD-01, TM-03; 14–16 → SD-01, CT-11 |
| [Quality](sdlc-quality-gates.md) | 1–10 → SD-02, CT-09; 11–13 → SD-02; 14–16 → SD-02, CT-09 |
