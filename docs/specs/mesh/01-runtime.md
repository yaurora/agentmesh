# 01 — Runtime, Installation & Node Supervision (`MS01`)

[Modular Map](README.md) · [PRD §4 FR-5.5](../../product/prd.md#fr-5-paseo-plugin-integration--cross-platform-ui) · [PRD §4 FR-8.3](../../product/prd.md#fr-8-setup-config-generation--diagnostics) · [Acceptance Index](../acceptance.md)

> **ADR-0016 scope note (2026-12-20):** For Paseo-native discovery and collaboration ([`paseo-native-mesh.md`](../paseo-native-mesh.md)), mandatory `google/agentmesh` Hub/Router startup is retired by [ADR-0016](../../adr/0016-paseo-native-mesh-and-agent-teams.md). `MS01` remains binding for the legacy/non-Paseo (`acp://`/`a2a://`) managed-node track.

**Default since 2026-12-22.** Install and enable the plugin to use [Paseo Native](../paseo-native-mesh.md). Acquisition, local node supervision, credential rotation and bridge setup below apply only to the optional Google integration.

## Responsibilities

- Acquire `@agentmesh/paseo` from trusted GitHub release provenance so users only install the plugin with no manual setup, path entry, service configuration, key work, daemon steps, or recovery.
- Keep the Git source and `agentmesh` identity across releases. [PA-07](../acceptance.md) checks native per-host update approval, activation and grant continuity. Package verification is independent of node enrollment.
- Acquire the pinned `google/agentmesh` (`v0.4.0+`) runtime archive and verify pinned archive and executable digests before launch.
- Automatically prepare and supervise an **enrollment-capable** owned local runtime with owner-only permissions, durable host identity, and no LAN IP pinning (local health active, `/readyz` allowed `503` until [02](02-discovery-enrollment.md) and [04](04-connections.md)), auto-recovering owned processes only.
- Leave explicit external defaults and external services (`com.google.agentmesh.node` or manual daemons) untouched on failure with no automatic migration, replacement of trust records, or external takeover, and enforce verified readiness before using external runtimes.

## Actors, Inputs & Resulting Information

- **Actors:** Host operator (via Paseo UI), Paseo Plugin Manager, Local Runtime Supervisor.
- **Inputs:** GitHub release metadata, pinned runtime asset checksum, isolated plugin state directory, optional operator registration of an external node.
- **Conceptual Information Records** *(illustrative domain state only, not wire schemas or existing APIs)*:
  - `RuntimeAcquisitionRecord`: version, archive digest, verified provenance flag, target install directory.
  - `OwnedServiceRecord`: owner marker, process identifier plus OS process start identity, runtime binary digest, isolated state path, readiness stage (`unconfigured` vs. `enrolled_ready`).
  - `ExternalRuntimeRef`: endpoint reference, pinned peer identity, operator registration source, explicit health/permission/ownership verification status.

## Happy Path

1. Normal user installs `@agentmesh/paseo` inside Paseo Desktop/Mobile with zero terminal, path, service config, key, or daemon actions.
2. Runtime supervisor verifies pinned `google/agentmesh` archive and executable digests before running binaries from the plugin-owned directory.
3. On first launch with an empty profile, the supervisor persists the durable host key under owner-only permissions and starts an enrollment-capable owned local runtime without LAN IP pinning (`/readyz` allowed `503` pre-enrollment until [02](02-discovery-enrollment.md) and [04](04-connections.md)).
4. Owned process faults or reload keep the same Peer ID, while update or rollback preserves host identity, enrolled trust records, external node refs, grants, and run history.

## Denial, Outage & Recovery

- **Digest or provenance failure:** Archive mismatch aborts before extraction, deletes temporary staging artifacts, leaves existing binaries untouched, and prompts recovery in [Cockpit Settings](10-cockpit.md).
- **Pre-enrollment readiness state:** Local health passes while `/readyz` may return `503` before enrollment completes. Enrollment (`02`) and live router attachment (`04`) must succeed before mesh discovery starts.
- **Owned vs. external termination safety:** Before terminating or recovering any supervised process during self-healing, reload, disable, or uninstall, the supervisor verifies **both** the plugin ownership marker and the OS process start identity. Bare PID matches never authorize killing or taking over a process, preventing interference with a reused PID or an external service such as `com.google.agentmesh.node`.
- **External runtime readiness:** Operator-registered external nodes stay blocked until health, ownership, permissions, and identity are explicitly verified.
- **Upgrade on macOS.**
  - *Passive reuse & `NODE_ADDRESS_MISMATCH`:* Preserve explicit choices, a previously enrolled private identity, and the platform default. Otherwise check the [dedicated legacy profile](../../architecture/design.md#persistent-two-mac-discovery) before creating a network, and block unverified bindings. Report `NODE_ADDRESS_MISMATCH` on control-plane address rejection and reconnect when the same socket returns, with no automatic takeover, DB migration, LaunchAgent edit, or kill.
  - **Missing local bridge token.** If only the expected `bridge.token` is absent on the eligible Apple Silicon follower below or on a stopped dedicated `io.github.yaurora.agentmesh.node` LaunchAgent Mac (verified owner-only plist, `KeepAlive: true`, binary, `--data-dir`, `--config`, `--ca-cert`, pinned `hub.crt`, inactive socket, and no address rejection), recheck its restricted service binding, create the owner-only local token and verify it before retrying normal discovery automatically. Never take over or launch a child for a LaunchAgent-managed node; let `launchd` respawn it. Preserve all enrollment and access records. Refuse recovery for a live socket, unverified plist, uncertain job status, missing pin, unsafe files or mismatched route, and report the failing check in **Run checks** without exposing paths or secrets. Never replace an existing token. A write failure returns `BRIDGE_TOKEN_MISSING` and zero peers. Only then offer **Restore bridge token** to retry with the same checks. *(Covered by automated fixtures; live two-Mac `0.1.5` verification remains pending.)*
  - *Explicit co-located Settings repair:* For an Apple Silicon macOS app profile with co-located `NODE_ADDRESS_MISMATCH`, one operator-confirmed Settings action runs server-derived single-use `node`-role recovery after checking static MCP binding (A2A optional), local `hub.crt` SAN coverage of old and `.local` names, and the same approved peer's old and current keys in that local hub, keeping external settings, policy, grants, and Peer ID unchanged once `launchd` restores readiness. Isolated stock `v0.4.0` TLS loopback tests verified drift recovery with same peer and router after unassisted restart plus wrong-authority refusal, and SDK fixtures verified consent and no-credential-path checks. Live legacy LaunchAgent, `.local`/LAN, and named Mac proofs remain unverified.
  - *Unmanaged legacy follower restart:* Separate from manual co-located repair, when defaults on `darwin arm64` auto-detect an unmanaged follower `agentmesh-paseo` profile (`0700` dir, `0600` `agent.db` and `bridge.token`, pinned `hub.crt`, verified `v1alpha1` YAML with static `mcp://paseo`, absent or `ECONNREFUSED` socket, and both LaunchAgent plist and `launchctl` job confirmed missing), eligibility rechecks after acquiring the pinned `v0.4.0` binary and `startLegacyNode` restores only that child until confirmed original Peer ID and router attachment, stopping only its own child on change or dispose under generation guards. Prefer an eligible DNS name from the pinned certificate. Resolve for at most two seconds and probe all distinct answers concurrently with a separate two-second deadline. A refused or stalled first answer must leave other routes usable. Accept only the original certificate and exact router ID in an advertised router address. Reject a partial match, an ID in another field or malformed framing. Use dual-stack `/dns/` routes for resolved names so an IPv6 answer remains usable. Upgrade a matching single `/dns4/` route even when the verified URL is unchanged, keeping its router port. Change only the enrolled URL and router addresses, retaining `expire_time`, key metadata, identity and grants. Do not re-enroll, repair credentials or change daemon jobs. Let stock manage normal renewal. Keep an attached child through interface changes. Restart after two consecutive failed attachment checks.
  - *Follower diagnostics:* For a failed launch, report `LEGACY_NODE_NOT_READY` (core `UNREADY`) when the pinned hub advertises the enrolled router, otherwise `LEGACY_HUB_UNAVAILABLE` (core `UNREACHABLE`) when the route cannot be confirmed. Both retry automatically with backoff and support Run checks. Status, discovery and Doctor must agree and omit addresses, paths and secrets. Identity, binding and import verification failures stop with `FORBIDDEN`. Earlier controlled stock `v0.4.0` tests verified same Peer ID recovery after a stale socket, stale URL and hub move (real Mac pair and extended soak remain unverified).

## Module Handoff

Hands an enrollment-capable local runtime (`MS01` verified, durable host identity present) to [02 — Discovery, Bootstrap & Enrollment](02-discovery-enrollment.md).

### Local implementation boundary · 2026-12-20

The managed macOS build selects a slot by pinned archive digest and verifies both executables before use. The original unversioned folder is eligible only for its historical pin. A failed digest check stops the launch. A compatible rollback selects its own slot and keeps the same private identity. Verify real plugin upgrade separately from synthetic cache selection.

## Acceptance Cases

- **`MS01-01` (`positive` — Verified install-only setup and pre-enrollment runtime):** Clean Mac with empty profile installs `@agentmesh/paseo`, verifies pinned archive and executable digests, persists a durable host key with restricted permissions, avoids LAN IP pinning, and automatically starts a healthy owned loopback runtime (`503` allowed on `/readyz` pre-enrollment, `LOCAL ONLY` label, same Peer ID on reload) with zero terminal commands -> auto-prep proceeds to [02](02-discovery-enrollment.md).
- **`MS01-02` (`negative` — Digest mismatch fails closed):** Tampered or mismatched `google/agentmesh` binary archive -> verification fails before extraction, zero untrusted binary bytes land in the runtime directory, and [Settings](10-cockpit.md) displays an actionable recovery step.
- **`MS01-03` (`positive` — Update and rollback continuity):** Plugin updates forward or rolls back across compatible releases -> durable per-host identity, enrolled memberships, grants, external node registrations, and run history remain intact across restarts without re-enrolling. A fixture with an absent token and either an absent or refused socket rediscovers the original peer without a Settings call. After a write failure a retry must revalidate the profile.
- **`MS01-04` (`positive` — Owned-only uninstall boundary):** Operator uninstalls `@agentmesh/paseo` on a host also running an external node (`com.google.agentmesh.node` or manual daemon) -> only services matching plugin ownership and process start identity stop, while external services keep running untouched.
- **`MS01-05` (`negative` — PID reuse blocks stop):** Recorded PID now belongs to an unrelated OS process with a different start identity -> supervisor refuses termination, clears stale runtime tracking for inspection, and surfaces a diagnostic notice.
- **`MS01-06` (`negative` — Unverified external node blocked):** Operator registers an external runtime whose health, ownership, permissions, or peer identity fails verification -> node remains marked unavailable and cannot receive discovery trust or placement.
