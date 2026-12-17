# ADR-0011 — Collaborate through an open Paseo app without a dedicated mesh hub

**Rejected / Superseded by [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md) · 2026-12-17.**

Two Macs can both be online in Paseo while the [LAN hub](../architecture/design.md#persistent-two-mac-discovery) is unreachable. Today the plugin waits for node discovery before it even tries to introduce them. For one owner's machines, use the app's existing authenticated connections to carry work between plugin installations. Do not require a third machine, an always-on role on either Mac, node enrollment or another pairing step.

## Disposition and historical empirical observation

- **Why rejected for product architecture:** Closing the Paseo desktop/mobile app or laptop stops coordination and delivery, and app-only transport shuts out non-Paseo headless, Linux, and GPU machines. This fails the fault-tolerant, autonomous SDLC delivery network North Star established in [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md).
- **2026-12-17 live HF-01 empirical lab observation:** Diagnostic fixture `test/paseo/hf01/` (`b35fade65f06eca6`) ran on two arm64 Macs with Paseo Desktop `0.21.3` (remote Mac A over Paseo E2EE relay with the trial screen open; local Mac B with the trial screen never opened). Cycle 1 (first connection) passed in `1,271 ms` and Cycle 2 (Mac B plugin reload) passed in `1,522 ms`; reconnect, route replacement, `0.21.5`, and mobile remained untested.
- **Archived spike implementation:** The exploratory hub-free spike (`packages/mesh-core/src/transport/envelope.ts`, durable `(sender, requestId)` deduplication in `packages/mesh-core/src/transport/receiver.ts`, and removal tombstones in `packages/mesh-core/src/transport/machines.ts`) is preserved on local branch `archive/hub-free-spike` for selective reuse in Plane 2 of [ADR-0012](0012-delivery-anchor-and-autonomous-failover.md).

## What the owner sees

Add each host to Paseo and install Agent Mesh on both. Open Mesh on either host. The app introduces compatible installations automatically, even if the other host's Mesh screen has never opened. Select a team, review the plan and send work. Native **Pair Host** is not part of this flow.

The app must be connected to both hosts to exchange work. Closing it pauses delivery, **not** a session already running on a worker. A worker may continue within its existing grant and record results locally; it must wait for any new permission, reservation or protected decision it cannot obtain. Reopen the app to reconcile. There is no promise of unattended host-to-host delivery while all apps are closed. An existing Paseo connection may itself use a relay.

## Why this needs a feasibility check

Checked against `@getpaseo/plugin` and `@getpaseo/client` 0.21.3 and the [Paseo plugin reference](https://paseo.sh/docs/plugins/reference.md):

- `useHosts()` lists configured app hosts, including offline hosts. `getPaseoClient(serverId)` borrows an online host's `PaseoApi`. Neither proves Agent Mesh is installed. The public `PaseoApi` has no plugin RPC method. Do not use raw agent creation as a substitute for the receiving plugin's checks.
- `context.paseo.hosts.client(serverId)` uses connections saved on the **daemon**, not the app's host list. Requiring those registrations would recreate the setup problem. Do not copy daemon credentials, relay keys or pairing links.
- `PluginClientContext.rpc` reaches its own installation. The proposed bridge between installations relies on the **undocumented shared JS runtime** from [ADR-0009](0009-app-introduced-machines.md). Neither the host picker nor a simulated registry proves that two installations can exchange messages in a real app.

**First gate, before building dispatch:** on two clean Macs with no mesh services, have each [client entry](../../packages/paseo-plugin/index.client.tsx) register a narrowly scoped, disposable callback backed by its own RPC. With just one Mesh screen open, round-trip a fresh challenge through both installations, matching each daemon's `hosts.list().self.serverId` to its online app host. Repeat after reconnect and plugin reload. If isolation or lifecycle prevents this, stop: use supported host summaries for diagnostics only and report that collaboration is unavailable. Do not silently use the old mesh, request credentials, or call an internal Paseo API. The old notification path also needs the node and cannot rescue this case.

## Proposed delivery contract

1. **Introduce.** Move registration out of [the screen's discovery effect](../../packages/paseo-plugin/client/mesh-screen.tsx). Each installation registers independently of `/healthz` and unregisters on disposal. Treat the app and installed plugins as trusted per Paseo's model; a registry entry, label or claimed ID alone is not identity. Check each side's own authenticated connection, server ID and installation public key. Bind fresh signed challenges to both IDs and keys, protocol version and expiry. Persist membership only after verification; require both sides to confirm before exchange. Reject ambiguous IDs, changed keys and replay. Never register private keys, generic RPC access or credentials.
2. **Authorize on the receiving daemon.** The app forwards typed, bounded messages; it does not grant execution authority. Bind signatures to sender, recipient, operation, request ID and payload digest. Validate schema, signature, membership, removals and scope before processing. For dispatch, independently verify the approved run revision, execution grant, repository binding, worker capabilities and provider permissions. A valid signature alone never authorizes a launch. Keep validation, task records and reconciliation in the host-independent core; keep app APIs in the Paseo adapter.
3. **Deliver and reconcile.** The source persists an outbound request before sending. The receiver durably deduplicates by sender and request ID, rejects changed content under the same ID and records acceptance before launch. After a lost reply, app restart or concurrent delivery by two apps, look up the same attempt before retrying. An uncertain launch stays unresolved, never a second launch. Recheck authorization before sending queued work. Resume signed team-state sync and verified, bounded Git bundle and artifact transfers from acknowledged progress.
4. **Disconnect or remove.** Mark stale installations unavailable immediately. Distinguish offline, plugin unavailable, incompatible version, identity mismatch and denied operations. Never substitute a different host. On reconnect exchange removals before ordinary traffic, revalidate both bindings and reconcile pending results. Explicit removal blocks reintroduction by stale apps; losing one app connection is not removal.

## Compatibility and release checks

[HF-01–HF-10](../specs/acceptance.md#hub-free-app-transport) and the [app scenarios](../specs/bdd/hub-free.feature) define acceptance for this proposal only. They do not satisfy the other product gates.

This proposes changing the introduction proof in ADR-0009 and the Google-only transport assumption in [distributed team state](../specs/distributed-team-state.md#membership-authorship-and-transport), **not** the separation of records from [execution authority](0007-distributed-team-state.md). Keep [Google MCP/A2A](0002-dual-protocol-a2a-and-mcp-over-agentmesh.md) separate for existing integrations. An app identity is not a Google peer ID. Do not synthesize peer headers, reuse bridge credentials, convert existing grants or remap signed history by label. Preserve existing data and route in-flight work only over its original trust boundary. Require verified identity continuity before migrating records; otherwise leave them separate.

- **Core tests:** forged or replayed messages, removed membership, stale approval, wrong repository and tampered chunks cause no side effects. A repeated request yields one attempt even if the first acknowledgement is lost.
- **Paseo harness:** two client entries, one visible screen, no node; test reconnect, replacement, isolated runtimes, missing plugin and simultaneous apps. No secrets in messages, registry, notifications or logs. Existing Google routes still reject unauthenticated calls.
- **Live desktop gate:** after the challenge gate, introduce both Macs within one sync cycle, dispatch an approved task, close the app after acceptance, let the worker finish, then reopen and verify one attempt and its returned Git bundle. Remove a machine and verify reconnect does not restore access. No manual network setup or second trust prompt. Record phone, separate-network and protected succession results separately; desktop evidence cannot close those gates.
