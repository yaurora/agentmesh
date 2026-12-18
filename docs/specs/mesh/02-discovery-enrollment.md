# 02 — Discovery, Bootstrap & Enrollment (`MS02`)

[Modular Map](README.md) · [PRD §4 FR-1.3](../../product/prd.md#fr-1-reusable-mesh-core-agentmeshcore--hostruntimeadapter) · [PRD §4 FR-8.3](../../product/prd.md#fr-8-setup-config-generation--diagnostics)

## Responsibilities

- Keep unauthenticated Paseo host presence strictly separate from authenticated `google/agentmesh` service discovery.
- Seed restrictive deny-by-default policy rules before bootstrapping or joining any node (overriding `google/agentmesh` `v0.4.0`'s open development default when unseeded in `internal/standalone/standalone.go`).
- Let an ordinary computer create a temporary private network directly from the UI with zero paid always-on servers, mandated providers, or public network requirements.
- Enforce single-use invitation enrollment and separate publication (`allowed_publish`), consumption, and target grants.
- Complete node readiness (`/readyz == 200`) and authenticated `system://mesh.catalog` visibility once enrollment and [router attachment](04-connections.md) succeed.

## Actors, Inputs & Resulting Information

- **Actors:** Initiating host operator, Joining host operator, Enrollment/Bootstrap Authority.
- **Inputs:** Enrollment-capable runtime from [01](01-runtime.md), restrictive initial policy profile, temporary network request or single-use invitation artifact.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `TemporaryNetworkSession`: session scope, creator host boundary note (explicitly bounded by host session availability), seeded deny-by-default baseline flag.
  - `SingleUseInvitation`: single-use identifier, expiration deadline, target network reference, consumed flag (never emitted in discovery metadata or plain logs).
  - `CatalogPolicyGrants`: explicit `allowed_publish` scope, separate consumption grant, separate target restriction (`system://mesh.catalog` read privilege kept separate from execution/Anchor rights).

## Happy Path

1. Before first network startup, provisioning seeds a restrictive deny-by-default policy file so unauthenticated peers receive zero open development permissions.
2. Host A initiates a temporary private network via UI on an ordinary computer with transparent session-bounded availability.
3. Host A issues a short-lived single-use enrollment invitation for Host B without inventing new Paseo SDK requirements or hardcoding a single bootstrap transport.
4. Host B redeems the invitation, receives enrolled mesh credentials, seeds its local restrictive policy, attaches to an authenticated router ([04](04-connections.md)), transitions `/readyz` to `200`, and discovers authorized peers via `system://mesh.catalog`.

## Denial, Outage & Recovery

- **Unseeded open policy blocked:** Starting bootstrap without a seeded restrictive policy fails closed before opening listener or enrollment endpoints.
- **Paseo host list boundary:** Paseo UI paired hosts remain non-mesh convenience targets until enrolled. Unenrolled hosts cannot query `system://mesh.catalog`, establish `/mesh/` connections, or run tasks.
- **Grant separation:** Possession of `system://mesh.catalog` read permission alone does not permit publishing services (`allowed_publish` required), consuming peer services (consumption grant required), or invoking restricted targets (`target` grant required).
- **Re-enrollment & returning identity:** Pre-enrolled nodes (including headless Linux/GPU `acp://` workers and `a2a://` experts) restore authenticated catalog discovery on restart only with valid enrolled credentials and verified peer identity. Expired or replayed invitations fail closed with actionable Cockpit recovery guidance.

## Module Handoff

Hands enrolled peers with verified catalog visibility (`MS02`) to [03 — Trust Checks, Pairing & Access Control](03-pairing-access.md).

## Acceptance Cases

- **`MS02-01` (`positive` — Seeded temporary bootstrap and join):** Initiator creates an ordinary-PC temporary private network from UI with restrictive deny-by-default policy seeded pre-start, issues a single-use invitation, and joining Mac enrolls, attaches via [04](04-connections.md), reaches `/readyz == 200`, and sees authenticated discovery with zero paid servers or public exposure.
- **`MS02-02` (`negative` — Pre-mesh Paseo list blocked from mesh access):** An unenrolled host visible in Paseo's local host list attempts to read `system://mesh.catalog` or invoke a mesh service -> rejected fail closed without joining mesh discovery.
- **`MS02-03` (`negative` — Unseeded policy or reused invitation denied):** Bootstrap without seeded restrictive policy OR reuse/expiry of a single-use invitation -> rejected before admission with zero partial credentials persisted.
- **`MS02-04` (`negative` — Catalog read alone cannot publish or consume):** Enrolled peer granted only `system://mesh.catalog` read permission attempts to publish a service without `allowed_publish` OR call a service without matching consumption and target grants -> denied fail closed (`403`).
- **`MS02-05` (`negative` — Zero credential leakage in bootstrap/discovery):** Invitation payloads, catalog announcements, UI displays, and diagnostic logs contain zero raw tokens, private keys, or unauthenticated pairing secrets.
- **`MS02-06` (`positive` — Returning enrolled identity restores discovery):** Pre-enrolled host restarts or updates while keeping valid enrolled credentials and verified peer identity -> restores authenticated catalog discovery without re-enrolling, while invalid or revoked credentials fail closed.
