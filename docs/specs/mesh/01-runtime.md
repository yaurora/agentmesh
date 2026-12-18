# 01 — Runtime, Installation & Node Supervision (`MS01`)

[Modular Map](README.md) · [PRD §4 FR-5.5](../../product/prd.md#fr-5-paseo-plugin-integration--cross-platform-ui) · [PRD §4 FR-8.3](../../product/prd.md#fr-8-setup-config-generation--diagnostics) · [Acceptance Index](../acceptance.md)

## Responsibilities

- Acquire and verify the `@agentmesh/paseo` plugin from trusted GitHub release provenance with zero manual terminal commands, path entry, or daemon scripts.
- Acquire the pinned `google/agentmesh` (`v0.4.0+`) runtime archive and verify its release digest before extraction.
- Prepare an **enrollment-capable** local runtime with restricted state permissions and durable per-host cryptographic identity, passing a local health check before enrollment (allowing pre-enrollment `/readyz` HTTP `503` until [enrollment](02-discovery-enrollment.md) and [router attachment](04-connections.md) complete).
- Supervise only owned local services, preserve external nodes untouched, and enforce verified readiness before using external runtimes.

## Actors, Inputs & Resulting Information

- **Actors:** Host operator (via Paseo UI), Paseo Plugin Manager, Local Runtime Supervisor.
- **Inputs:** GitHub release metadata, pinned runtime asset checksum, isolated plugin state directory, optional operator registration of an external node.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `RuntimeAcquisitionRecord`: version, archive digest, verified provenance flag, target install directory.
  - `OwnedServiceRecord`: owner marker, process identifier plus OS process start identity, runtime binary digest, isolated state path, readiness stage (`unconfigured` vs. `enrolled_ready`).
  - `ExternalRuntimeRef`: endpoint reference, pinned peer identity, operator registration source, explicit health/permission/ownership verification status.

## Happy Path

1. Operator installs `@agentmesh/paseo` from the trusted GitHub release channel inside Paseo Desktop/Mobile.
2. Runtime supervisor checks the pinned `google/agentmesh` release asset digest in memory or staging before extracting binaries into the plugin-owned directory.
3. On first launch, the supervisor loads or generates the durable per-host cryptographic key under owner-only permissions and starts an enrollment-capable local runtime verified via local health checks (deferring `/readyz == 200` and mesh identity publication until [02](02-discovery-enrollment.md) and [04](04-connections.md)).
4. Update or rollback replaces only plugin binaries while preserving per-host identity, enrolled trust records, external node refs, grants, and run history.

## Denial, Outage & Recovery

- **Digest or provenance failure:** Archive mismatch aborts before extraction, deletes temporary staging artifacts, leaves existing binaries untouched, and prompts recovery in [Cockpit Settings](10-cockpit.md).
- **Pre-enrollment readiness state:** Local health passes while `/readyz` may return `503` before enrollment completes. Enrollment (`02`) and live router attachment (`04`) must succeed before mesh discovery starts.
- **Owned vs. external termination safety:** Before terminating any supervised process during reload, disable, or uninstall, the supervisor verifies **both** the plugin ownership marker and the OS process start identity. Bare PID matches never authorize killing a process, preventing termination of a reused PID or a shared external service such as `com.google.agentmesh.node`.
- **External runtime readiness:** Operator-registered external nodes stay blocked until health, ownership, permissions, and identity are explicitly verified.

## Module Handoff

Hands an enrollment-capable local runtime (`MS01` verified, durable host identity present) to [02 — Discovery, Bootstrap & Enrollment](02-discovery-enrollment.md).

## Acceptance Cases

- **`MS01-01` (`positive` — Verified install and pre-enrollment runtime):** Clean Mac installs `@agentmesh/paseo` from trusted GitHub release provenance, verifies the pinned `google/agentmesh` archive digest before extraction, persists a durable host key with restricted permissions, and exposes a healthy enrollment-capable local runtime (`503` allowed on `/readyz` pre-enrollment) with zero terminal commands -> UI proceeds to bootstrap/join (`02`).
- **`MS01-02` (`negative` — Digest mismatch fails closed):** Tampered or mismatched `google/agentmesh` binary archive -> verification fails before extraction, zero untrusted binary bytes land in the runtime directory, and [Settings](10-cockpit.md) displays an actionable recovery step.
- **`MS01-03` (`positive` — Update and rollback continuity):** Plugin updates forward or rolls back across compatible releases -> durable per-host identity, enrolled memberships, grants, external node registrations, and run history remain intact across restarts without re-enrolling.
- **`MS01-04` (`positive` — Owned-only uninstall boundary):** Operator uninstalls `@agentmesh/paseo` on a host also running an external node (`com.google.agentmesh.node` or manual daemon) -> only services matching plugin ownership and process start identity stop, while external services keep running untouched.
- **`MS01-05` (`negative` — PID reuse blocks stop):** Recorded PID now belongs to an unrelated OS process with a different start identity -> supervisor refuses termination, clears stale runtime tracking for inspection, and surfaces a diagnostic notice.
- **`MS01-06` (`negative` — Unverified external node blocked):** Operator registers an external runtime whose health, ownership, permissions, or peer identity fails verification -> node remains marked unavailable and cannot receive discovery trust or placement.
