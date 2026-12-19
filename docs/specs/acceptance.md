# Product acceptance and behavior specifications

**Mesh boundary.** [ADR-0013](../adr/0013-mesh-product-boundary.md) governs the [PRD](../product/prd.md) and linked scenarios. Directly delegate an authorized task to an eligible peer without SpecWeft, a project standard or a persistent team. Inspect the attempt, tested revision and results. Missing required execution evidence must block a successful verdict. A passing check alone makes no claim about coverage of a changed requirement. Existing SDLC scenarios retain regression and safety coverage while their surfaces remain.

**Scope: the entire [PRD](../product/prd.md) and its linked product specifications.** This is the acceptance contract, not a test report. The [Gherkin features](bdd/) define Given/When/Then examples. The [discovery bindings](../../test/acceptance/discovery.mjs) cover simulated PL-02. The [Pulse Mesh bindings](../../test/acceptance/pulse-mesh.mjs) cover the seven SDK examples tagged `@paseo` in [pulse-mesh.feature](bdd/pulse-mesh.feature). Parsing a feature, compiling its examples or passing an unrelated test does not verify behavior.

Run `npm run acceptance -- PL-02:core PL-02:paseo` for the discovery harness. The runner expands all features and writes `dist/acceptance.json` with a separate result per example and evidence environment. It records the source revision (including a dirty marker), a SHA-256 of the harness inputs and compiled core, platform, Node and SDK versions, date and observations. The OS names in the core examples are synthetic provider labels, not live platform tests. The Paseo harness uses the SDK host, public peers RPC and discovery tool; it is not an app transport trial.

Run `npm run acceptance -- UI-01:paseo UI-02:paseo UI-07:paseo UI-08:paseo` for the executable UI subset. It uses the bundled plugin entry, simulated host registrations and React renderer. It checks sidebar entry, both navigation layouts, Explorer registration, both machine inspection layouts and entry to rename. These seven examples exercise the local plugin. [Repository Delivery](repository-delivery.md#local-implementation) identifies the additional Git, routing and simulated dispatch checks. The separate `@visual` observations require a human, including checks of writes, event history and approval effects against the appropriate authoritative record.

A selector is a criterion, optionally followed by a colon and evidence tag. All requested rows must be present and pass. Unknown selectors, unbound steps, blocked, failed, stale and missing evidence fail the requested gate. Results are recomputed, never imported from prior runs. `npm run acceptance -- PL-02` also requires real platforms. Without selectors the inventory gate requests every row (even deferred examples); it is intentionally incomplete, not the v1 release decision.

See the [implementation gap analysis at 0d319bc](../architecture/implementation-gaps.md) for code and test references, missing integrations and outstanding evidence by criterion. It does not change these requirements.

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
| PL-09 | J4, FR-6.1, FR-6.2, FR-6.3, FR-6.4, FR-6.5, FR-7.3 | Native access defaults off. Both authorized routes pin exactly one host, reject stale replacements and revoke independently of membership. |
| PL-10 | FR-7.2, FR-7.3, FR-7.4 | Enforce peer, operation, scope, policy, TTL and revocation. Record task-wide stopping separately from per-operation expiry. |
| PL-11 | FR-7.5, FR-8.1, FR-8.2 | Doctor distinguishes each setup failure from a valid empty catalog; generated YAML contains correct targets and no secrets or egress grants. |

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

*Target gates under [ADR-0012](../adr/0012-delivery-anchor-and-autonomous-failover.md). Phase 1 (`16` Anchor tools) is live two-Mac S1–S7 verified at `44a2300` ([Step 1D evidence](../architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17)); Phase 2 (`#82`–`#84`, target `19` Anchor tools, D1–D4) is a confirmed design target with Step 2A (`#82`) in progress (not yet implemented or live-verified), and Phase 3 gates remain open. Not yet bound into `docs/specs/bdd/*.feature` so the current 56-criterion BDD inventory stays unchanged.*

- **Phase 1 — Delivery Anchor & Stock `google/agentmesh` `v0.4.0` Compatibility (live-verified `44a2300`):**
  - Always-On Delivery Anchor co-located with `agentmesh-one` persists authoritative Goal/Run/Task/Attempt state, monotonic fencing epochs, and heartbeat leases across worker/app restarts (`S6`).
  - Stock `v0.4.0` compatibility mode (`X-Peer-Id` + Anchor-signed lease/epoch tokens + durable `(sender, requestId)` deduplication) operates without `patches/agentmesh-node-peer-binding.patch` (`S1`).
  - Off-device Git milestone refs (`refs/agentmesh/<run>/<task>/<attempt>`) and `<512 KiB` SHA-256 artifact chunks survive worker disconnect below upstream `#1091`'s 1 MiB ceiling (`S2`, `S3`), with Class A failover and Class B pre-approval/anti-replay guardrails verified (`S3`–`S5`).
- **Phase 2 — Autonomous Verification, Bounded Repair & Cockpit UI (`#82`–`#84`; target, not yet implemented or live-verified):**
  - **Step 2A (`#82`, in progress):** Anchor expands from `16` to `19` MCP tools (`anchor_claim_verification`, `anchor_submit_verdict`, `anchor_list_workers`); `LeaseToken.role` (`execution | verification`) fences execution vs. verification leases; Watchdog expires `verifying` leases; D2 `prefer_different_peer` selects `verifierPeerId !== producerPeerId` when another eligible peer is online (or annotates `same_peer_fresh_worktree` on sole-worker fallback; optional `strict_different_peer`); D3 enforces `maxRepairRounds = 2` independently of `maxAttempts = 3` (capped at `(maxRepairRounds + 1) * maxAttempts` within `maxWallClockMs`); and `anchor_resolve_escalation` handles all 5 escalation kinds (`budget_exhausted`, `business_ambiguity`, `policy_conflict`, `class_b_approval`, `result_review`).
  - **Step 2B (`#83`, blocked by `#82`):** Paseo Bridge runs D1 `hybrid` isolated-worktree verification (`argv` commands with `shell: false` and Git hooks disabled, plus optional independent agent review; `command_only`/`agent_only` supported) and exposes Cockpit evidence/worker RPCs.
  - **Step 2C (`#84`, blocked by `#83`):** Paseo follows amended D4 (Overview, Teams, Machines, Settings and the separate repository Explorer), `{ goalId, escalationId }` notification deep links, 5-kind exception inbox actions, and `settings.tsx` Anchor configuration / local identity inspection across desktop and compact layouts.
- **Phase 3 — Multi-Node Admission & Class B `egress://` Hardening (target, not yet implemented):**
  - Class B mutations (PRs, merges, deploys) enforce Anchor epoch, short-lived attenuated Biscuit credentials, and `egress://` policy end-to-end; non-Paseo `acp://` headless workers and `a2a://` experts join the owner's mesh alongside Paseo app-introduced hosts.

### Pulse Mesh

[Final canvas](../design/README.md) · [User journeys J5–J7 and FR-11](../product/prd.md#fr-11--pulse-mesh) · [BDD cases](bdd/pulse-mesh.feature)

UI-02–04 cover the existing Explorer workflow. New Mesh work in that surface is limited to execution and handoff. All applicable design and safety gates still apply.

**Mandatory design gate.** For each affected criterion, identify the approved frame, compare the rendered wide and compact layouts, and exercise the interaction through its result. Record the evidence and any differences. A mismatch fails that criterion. Missing evidence leaves it unverified. Either outcome blocks acceptance of the affected UI, even when automated checks pass. Resolve differences in the implementation unless the product owner explicitly approves a revised design. Keep the approved canvas and related requirements in sync.

For #55, record the target UI observations below in addition to the existing release checks. Each row requires the scenarios tagged with its ID. SDK tests do not satisfy human visual review. Use both sizes and both themes, including long labels, focus, text scaling, touch and reduced motion. A design preview provides no runtime evidence.

| ID | PRD | Required observable result |
| --- | --- | --- |
| UI-01 | J5, FR-11.1 | One Mesh entry, Overview first, four global destinations in order. Decisions and projects open the right authorized context. No fifth tab, duplicate setup, global goal form or fictitious progress. |
| UI-02 | J5, FR-11.2 | Exactly one Delivery panel in the repository Explorer. Keep the native editor and chat. Inspect project evidence without entering a goal. |
| UI-03 | J5, FR-11.2 | Recognize custom paths and shared sections. Confirm ambiguous matches. Track sources separately from approval and current test evidence. Fail closed on inaccessible or stale data. A conflicting implementation flags dependent milestones. Only current, explicit decisions count toward the project standard. |
| UI-04 | J5, FR-11.2 | Assign drafts and review reports by role or skill. Block unmatched work. Draft only selected missing outputs under approved scope. Preserve existing files. Follow the task, member, host, native diff and conversation. No automatic approval or publication. |
| UI-05 | J6, FR-10.3, FR-11.3 | Create reusable teams and members, customize role, avatar, optional stack, skills, tools, prompt and memory. Preserve hierarchy, pinned work and isolation. |
| UI-06 | J6, FR-11.3 | Live shows real assignment and communication evidence with direction and age. Preserve the selected task across wide and compact layouts and protect private messages. |
| UI-07 | J7, FR-10.1, FR-11.4 | Map shows verified connection states and accessible discovery pulse. Node selection owns connection, disconnection, removal and approved project/skill assignment. |
| UI-08 | J7, FR-11.4 | Edit, cancel and restore a personal friendly name. Preserve the reported name, verified identity, permissions and routing, including with duplicate labels. |
| UI-09 | FR-5.3, FR-11.5 | Everyday settings contain agent, tool request policy and notifications. Advanced is collapsed. Saved defaults, validation and explicit consent survive navigation. |

### Persistent teams

[Team scenarios](bdd/teams.feature)

| ID | PRD | Pass condition |
| --- | --- | --- |
| TM-01 | FR-10.2 | Only scoped capabilities are advertised; reconnect refreshes readiness and stale facts cannot qualify a worker. |
| TM-02 | FR-10.3, FR-9.7 | A team survives restarts across projects without leaking memory. Edits preserve pinned runs, concurrent conflicts and import history; migration grants no new rights. |
| TM-03 | FR-10.4, FR-9.1 | Placement ranks eligible hosts, honors pins and limits, rechecks before launch and reuses exactly one current session per task. |
| TM-04 | FR-10.5, FR-7.2 | Normalize and bind the intended origin; reject ambiguous assignment until resolved. Project instructions can only narrow authority. |
| TM-05 | FR-10.5 | Interrupted transfers resume. Only verified declared outputs land in the reserved ref or run store; no partial publication or unauthorized path read. |
| TM-06 | FR-10.6, FR-7.3 | Native launches honor member choices, host defaults and mode policy without wrapping or shared credentials; record actual settings and unknown usage honestly. |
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

### Distributed delivery — [delivery.feature](bdd/delivery.feature)

| ID | PRD §2 and FR-9 | Pass condition |
| --- | --- | --- |
| SD-01 | Planning and staffing | Map each requirement to work and checks. Preview has no effects; enforce capacity, limits, dependency order and renewed approval for changes. |
| SD-02 | Independent verification | Required cells remain distinct. Invalid provenance cannot pass; only authorized bounded repairs consume allowance. Fresh verdicts are reproducible. |
| SD-03 | Integration and delivery | Verify the combined revision; each external write requires distinct current authority and a reconciled receipt or explicit unresolved outcome. |
| SD-04 | Incidents | Missing health is unknown; regressions pause promotion. Link sanitized reproduction to corrective work without implicit rollback. |
| SD-05 | Engineering memory | Only scoped, reviewed, current excerpts reach authorized recipients. Revoked knowledge cannot influence suggestions or expose hidden counts. |
| SD-06 | Outcomes | All nine measures match the [defined populations](sdlc-engineering-memory.md#define-outcomes-before-comparing-agents) after replay, including failed spend, empty denominators and exclusions. |
| SD-07 | End-to-end acceptance | Trace one requirement through two repositories, independent review, failed and repaired checks, actual artifact and lesson. Missing mobile proof blocks delivery. |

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
| [Repository Delivery](repository-delivery.md) | 1 → UI-01, UI-02; 2–3, 6–7 → UI-03; 4–5, 8 → UI-04 |
| [Live graph](live-agent-team-graph.md) | 1–10 → OP-01, TM-03, TM-06; 11–17 → OP-01, PL-05; 18 → OP-01, OP-03; 19–21 → OP-01, RL-03 |
| [Interrupted recovery](interrupted-task-recovery.md) | 1 → PL-05, HF-05; 2–8 → OP-02, CT-04; 9–14 → OP-03, CT-05; 15–20 → OP-03, CT-08; 21–22 → OP-02, OP-03; 23 → OP-01; 24 → OP-02 |
| [Coordination](cross-session-coordination.md) | 1–10 → OP-04; 11–16 → OP-04, SD-01; 17–21 → CT-11, OP-04; 22–23 → CT-05, OP-03; 24–26 → SD-03, OP-04; 27–29 → OP-04 |
| [Distributed state](distributed-team-state.md) | 1–10 → CT-10; 11–12 → CT-10, HF-08; 13–15 → CT-10 |
| [Planning](sdlc-planning-and-staffing.md) | 1–8 → SD-01, CT-01; 9–10 → SD-01, OP-04; 11–13 → SD-01, TM-03; 14–16 → SD-01, CT-11 |
| [Quality](sdlc-quality-gates.md) | 1–10 → SD-02, CT-09; 11–13 → SD-02; 14–16 → SD-02, CT-09 |
| [Delivery and incidents](sdlc-delivery-and-incidents.md) | 1–10 → SD-03; 11 → SD-03, CT-08; 12–16 → SD-04, SD-07 |
| [Memory and outcomes](sdlc-engineering-memory.md) | 1–7 → SD-05; 8–16 → SD-06, CT-09; 17 → SD-05, SD-07 |
