# 02 — Discovery, Bootstrap & Enrollment (`MS02`)

[Modular Map](README.md) · [PRD §4 FR-1.3](../../product/prd.md#fr-1-reusable-mesh-core-agentmeshcore--hostruntimeadapter) · [PRD §4 FR-8.3](../../product/prd.md#fr-8-setup-config-generation--diagnostics)

> **ADR-0016 scope note (2026-12-20):** For Paseo-native discovery ([`PN-01`](../paseo-native-mesh.md)), mandatory `google/agentmesh` Hub/Router startup and extra owner-enrollment steps are retired by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md). `MS02` remains binding for the legacy/non-Paseo (`acp://`/`a2a://`) track.

## Responsibilities

- Keep unauthenticated Paseo host presence strictly separate from authenticated `google/agentmesh` service discovery.
- Seed restrictive catalog-only deny-by-default policy rules before bootstrapping or joining any node (overriding `google/agentmesh` `v0.4.0`'s open development default when unseeded in `internal/standalone/standalone.go`).
- Automatically prepare a temporary local private network on first use on an ordinary computer with zero paid servers, mandated providers, public network exposure, or manual setup, while preserving durable identity and avoiding LAN IP pinning.
- Enforce single-use invitation enrollment and separate publication (`allowed_publish`), consumption, and target grants, and recover missed signing key rotations only via authenticated continuity from the same owned authority without substituting a different network or trusting an unauthenticated new key.
- Complete node readiness (`/readyz == 200`) and authenticated `system://mesh.catalog` visibility once enrollment and [router attachment](04-connections.md) succeed.

### Owner-visible availability

A registration belongs to the selected daemon. Its visibility does not imply a reverse registration, current service evidence or an authorized project. When the execution route fails, retain independently available authorized presence information with its source and age. A failed directory read is unknown, never proof of an empty network. Do not publish raw connection data or promote unverified hosts into discovery results. Return the total and at most the first 128 rows without routable IDs. Distinguish a failed read from invalid data at the RPC boundary without including raw errors. Keep duplicate labels distinct and keep the list independent of app or Mesh registration. See [MS02-02 and the outage review](../acceptance.md#owner-workflow-review).

## Actors, Inputs & Resulting Information

- **Actors:** Initiating host operator, Joining host operator, Enrollment/Bootstrap Authority.
- **Inputs:** Enrollment-capable runtime from [01](01-runtime.md), restrictive initial policy profile, temporary network request or single-use invitation artifact.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `TemporaryNetworkSession`: session scope, creator host boundary note (explicitly bounded by host session availability), seeded deny-by-default baseline flag.
  - `SingleUseInvitation`: single-use identifier, expiration deadline, target network reference, consumed flag (never emitted in discovery metadata or plain logs).
  - `CatalogPolicyGrants`: explicit `allowed_publish` scope, separate consumption grant, separate target restriction (`system://mesh.catalog` read privilege kept separate from execution/Anchor rights).

## Happy Path

1. Before first network startup, provisioning seeds a restrictive catalog-only policy file and configures listeners without LAN IP pinning.
2. On first use on an ordinary computer, the plugin automatically prepares a session-bounded local private network with empty remote services until explicit pairing/join.
3. Operator shares a short-lived single-use enrollment invitation for Host B without inventing new Paseo SDK requirements or hardcoding a single bootstrap transport.
4. Host B redeems the invitation under explicit pairing/trust consent (`03`), seeds its local restrictive policy, attaches to an authenticated router ([04](04-connections.md)), transitions `/readyz` to `200`, and discovers authorized peers via `system://mesh.catalog`.

## Denial, Outage & Recovery

- **Unseeded open policy blocked:** Starting bootstrap without a seeded restrictive policy fails closed before opening listener or enrollment endpoints.
- **Paseo host list boundary:** Paseo UI paired hosts remain non-mesh convenience targets until enrolled. Unenrolled hosts cannot query `system://mesh.catalog`, establish `/mesh/` connections, or run tasks.
- **Grant separation:** Possession of `system://mesh.catalog` read permission alone does not permit publishing services (`allowed_publish` required), consuming peer services (consumption grant required), or invoking restricted targets (`target` grant required).
- **Re-enrollment, missed key rotations & returning identity:** Pre-enrolled nodes (including headless Linux/GPU `acp://` workers and `a2a://` experts) restore authenticated catalog discovery on restart only with valid enrolled credentials and verified peer identity. If an owned node misses a signing key rotation while offline or during an address change, automatic recovery succeeds solely through authenticated continuity from the same owned authority. Unauthenticated new keys, silent different-network substitution, or expired/replayed invitations fail closed with actionable diagnostics (`10`).

## Module Handoff

Hands enrolled peers with verified catalog visibility (`MS02`) to [03 — Trust Checks, Pairing & Access Control](03-pairing-access.md).

### Local implementation boundary · 2026-12-20

The selected daemon supplies a bounded, read-only list even when the Mesh bridge is absent. A directory row is unassociated until a verified introduction succeeds. An empty result, unsupported response and failed read have distinct presentations. The isolated loopback probe exercises restart and directionality only.

## Acceptance Cases

- **`MS02-01` (`positive` — Seeded automatic temporary bootstrap and join):** Plugin seeds restrictive catalog-only policy pre-start without LAN IP pinning and automatically prepares an ordinary-PC local private network with zero paid servers or public exposure, issues a single-use invitation, and joining Mac enrolls under explicit consent, attaches via [04](04-connections.md), reaches `/readyz == 200`, and sees authenticated discovery.
- **`MS02-02` (`negative` — Pre-mesh Paseo list blocked from mesh access):** An unenrolled host visible in Paseo's local host list attempts to read `system://mesh.catalog` or invoke a mesh service -> rejected fail closed without joining mesh discovery.
- **`MS02-03` (`negative` — Unseeded policy, reused invite, or network substitution denied):** Bootstrap without seeded restrictive policy OR reuse/expiry of a single-use invitation OR unauthenticated new signing key / different-network substitution -> rejected fail closed before admission with zero partial credentials or replacement trust records persisted.
- **`MS02-04` (`negative` — Catalog read alone cannot publish or consume):** Enrolled peer granted only `system://mesh.catalog` read permission attempts to publish a service without `allowed_publish` OR call a service without matching consumption and target grants -> denied fail closed (`403`).
- **`MS02-05` (`negative` — Zero credential leakage in bootstrap/discovery):** Invitation payloads, catalog announcements, UI displays, and diagnostic logs contain zero raw tokens, private keys, or unauthenticated pairing secrets.
- **`MS02-06` (`positive` — Returning enrolled identity & authenticated missed-rotation recovery):** Pre-enrolled host restarts, updates, or reconnects across a missed signing key rotation with valid credentials, verified identity, and authenticated continuity from the same owned authority -> restores authenticated catalog discovery without replacing the enrolled identity or switching networks, while invalid/unauthenticated keys or revoked credentials fail closed.
