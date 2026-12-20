# 03 — Trust Checks, Pairing & Access Control (`MS03`)

[Modular Map](README.md) · [PRD §4 FR-6](../../product/prd.md#fr-6-hybrid-native-paseo-host-pairing-tailscale--paseo-relay) · [PRD §4 FR-7.2/7.3](../../product/prd.md#fr-7-security-policy--trust-boundaries) · [PRD §4 FR-10.1](../../product/prd.md#fr-10--persistent-agent-teams-across-one-owners-machines-target-plane-3-strategy) · [ADR-0009](../../adr/0009-app-introduced-machines.md)

> **ADR-0016 scope note (2026-12-20):** For Paseo-native machines ([`paseo-native-mesh.md`](../paseo-native-mesh.md)), extra owner-identity verification and manual pairing ceremonies on top of Paseo are retired by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md). Receiver-authoritative separation of repository `read` vs. `execute` access and pre-effect revocation rechecks remain mandatory across both Paseo-native and non-Paseo (`acp://`/`a2a://`) tracks.

## Responsibilities

- Enforce five independent security checks across host onboarding, team collaboration, and external mutations (items 1–2 apply to the **legacy/non-Paseo `google/agentmesh` transport** only; Paseo-native hosts reuse Paseo's authenticated connection directly under [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md), while items 3–5 remain mandatory across all tracks):
  1. **Mesh enrollment (`02`, legacy/non-Paseo transport):** Cryptographic admission into the owner's `google/agentmesh` network.
  2. **Same-app machine association ([ADR-0009](../../adr/0009-app-introduced-machines.md), legacy/non-Paseo transport):** Fast-path UX connecting two already-enrolled hosts in one Paseo app with no extra trust screen (never replaces enrollment and stays distinct from native Paseo pairing).
  3. **Explicit project and repository access:** Scopes which projects and Git remotes an enrolled peer may view or sync.
  4. **Explicit execution consent:** Separate permission authorizing autonomous worker/verifier execution on a peer (never bundled into project access).
  5. **Separate Class B consent:** Explicit human approval binding the exact operation, approved commit, and valid fencing epoch before external mutations (`09`), never generic per-epoch approval.
- Admit non-Paseo `acp://` workers and `a2a://` experts via enrolled credentials and explicit capability/project/execution grants without requiring Paseo Desktop.
- Reject unauthenticated client header spoofing, disallow introducing a new bilateral [ADR-0006](../../adr/0006-consent-based-machine-connections.md) path for target onboarding, and enforce revocations before replaying or admitting partitioned work.

## Actors, Inputs & Resulting Information

- **Actors:** Local operator, Enrolled Paseo peers, Enrolled non-Paseo `acp://`/`a2a://` peers.
- **Inputs:** Verified caller identity from node transport (never client headers alone), same-app host association under ADR-0009, separate project/repository grant, separate execution grant, revocation entries.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `TrustCheckBundle`: enrollment verified flag, optional ADR-0009 association record, explicit project/repo IDs, separate execution consent record, Class B approval reference.
  - `PeerRevocationEntry`: revoked peer identity, effective revision, quarantine disposition for held refs/artifacts.

> [!NOTE]
> **Target vs. `f7c3711` implementation boundary:**
> In `f7c3711`, local same-app machine introduction uses authenticated nonce and peer binding (not a new signed challenge protocol), and introduced machines may still cover locally bound projects. Strict separation of per-peer project access (`Check 3`) and execution consent (`Check 4`) across all peers is the target specification here.

## Happy Path

1. Two already-enrolled hosts in one Paseo app complete ADR-0009 same-app machine association with no extra trust screen, avoiding redundant enrollment prompts and exchanging zero raw secrets.
2. Operator grants Peer B explicit project/repository access (`Check 3`) for Repository X and separately grants explicit autonomous execution consent (`Check 4`).
3. Enrolled non-Paseo `acp://` and `a2a://` peers receive only explicit scoped capability, project, and execution grants without needing Paseo app presence.
4. Peer B requests a verified job only after node-authenticated identity matches active non-revoked entries across checks 1, 3, and 4 (plus check 5 in [09](09-verification-delivery.md) when external writes occur).

## Denial, Outage & Recovery

- **Client headers rejected as proof:** Caller claims passed solely in HTTP/MCP headers without cryptographic peer binding fail closed before policy evaluation.
- **Unbundled execution consent:** Granting project/repository access alone never authorizes worker launch or tool execution until explicit execution consent (`Check 4`) is recorded.
- **No bilateral workaround:** New target onboarding rejects creating any new [ADR-0006](../../adr/0006-consent-based-machine-connections.md) bilateral trust shortcut around enrollment and the five checks.
- **Partitioned revocations:** Revocation lists may lag across disconnected partitions. Upon reconnection and **before** replaying, synchronizing, or claiming any offline/cached work, revocations apply first and quarantine all work, bundles, or refs from removed peers.

## Module Handoff

Hands authorized, policy-bound peers (`MS03`) to [04 — Connections, Routers, Roaming & Outage Limits](04-connections.md) and [05 — Capabilities & Placement](05-capabilities-placement.md).

### Local implementation boundary · 2026-12-20

Linking a Git project, associating a team, accepting a connection and assigning a machine skill do not grant repository access or execution. The project editor controls local and peer grants. A read-only peer cannot receive dispatches. Receiver refusal is authoritative even after a sender has granted execution. An introduced machine starts with no execution grants. The receiver stores `executionProjects` separately from `projects`. The owner can enable execution only for a shared project. A project-only policy with no execution check cannot launch. Repeat the check after asynchronous lookups before sending a follow-up prompt or permission response. Removing that share also removes its execution grant. Restoring read access or reintroducing a removed installation cannot restore the grant. Legacy-only pairs keep their existing explicit trust levels during migration. A newly bound project cannot inherit a legacy share or dispatch permission, even when its ID matches an old share. A bridge token without an authenticated caller cannot enumerate a configured receiver’s projects.

## Acceptance Cases

- **`MS03-01` (`positive` — ADR-0009 fast path on enrolled hosts in one Paseo app):** Two already-enrolled hosts in one Paseo app complete same-app machine association -> association succeeds with no extra trust screen, no duplicate enrollment prompt, and zero exchanged shared secrets.
- **`MS03-02` (`negative` — Unenrolled host or spoofed caller header rejected):** Unenrolled host attempts ADR-0009 association OR caller injects an unauthenticated peer header -> rejected fail closed before machine trust or project access is granted.
- **`MS03-03` (`positive` — Non-Paseo peer participation):** Enrolled headless `acp://` worker or `a2a://` expert without Paseo installed holds explicit project and execution grants -> admitted solely under those scoped grants.
- **`MS03-04` (`negative` — Project access without execution consent blocks launch):** Peer has explicit project/repository read access (`Check 3`) while explicit execution consent (`Check 4`) is absent or denied -> agent launch and autonomous Class A execution fail closed.
- **`MS03-05` (`negative` — Execution consent cannot unlock Class B mutations):** Peer holds valid Class A execution consent (`Check 4`) without Class B approval (`Check 5`) -> external PR/merge/deploy mutation is blocked (`09`).
- **`MS03-06` (`negative` — Legacy bilateral path blocked for new target onboarding):** Flow attempting an ADR-0006 bilateral pairing shortcut around mesh enrollment and explicit project/execution checks fails closed.
- **`MS03-07` (`positive` — Revocation applied before replay quarantines outputs):** Operator revokes a peer during network isolation -> upon reconnect and prior to any replay or reconciliation, revocation takes effect and quarantines refs/artifacts authored by the removed peer.
- **`MS03-08` (`negative` — Stale partition cannot override revocation):** Returning partitioned peer attempts to commit or replay pre-revocation work against surviving peers -> rejected as quarantined until explicit operator disposition.
