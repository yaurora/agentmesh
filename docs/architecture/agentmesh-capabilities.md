# Using Google Agent Mesh from Paseo

This integration review covers [google/agentmesh at 2cd63a2][upstream] on 2026-12-15. **Current** describes this checkout. **Proposed** identifies experiments, without changing release gates or the approved [team graph](../specs/live-agent-team-graph.md) and [recovery](../specs/interrupted-task-recovery.md) specs.

The [distributed SDLC design](design.md#43-distributed-software-delivery) specifies the approved product workflows that build on this review. It leaves ACP attachment, enterprise deployments and preview integrations separate from the delivery requirements.

## What a team lead can see

A Codex lead wants Antigravity to implement a change on a devbox and Pi to verify it on a separate machine. The lead needs three different kinds of evidence.

- **Where work could run.** The [catalog][catalog] identifies providers and services. Peer evidence supplies labels. A peer can advertise several services and host several agents. Catalog fan-out can omit a peer that failed to respond. Even a successful refresh cannot establish that a missing worker has stopped.
- **Who took the work.** The destination must confirm the provider, peer, project and attempt. Keep the team role, requested provider, confirmed runtime and machine separate. A model listed by a gateway does not identify a running coding agent.
- **What happened.** Task events, approvals, verified results and checkpoints belong to the run. Discovery streams end when the query finishes. They cannot supply a live progress feed. Keep last-known assignments visible with their freshness and show unknown progress when the worker supplies no measure.

## What works in this checkout

The [node API][api] is the integration boundary. The plugin consumes all five [service types][types] and publishes two bridge protocols under [ADR-0002](../adr/0002-dual-protocol-a2a-and-mcp-over-agentmesh.md).

| Service | Current in Paseo | Proposed use and first proof |
| --- | --- | --- |
| `mcp://` | Inspect projects, delegate team tasks, track progress, answer permissions and recover verified checkpoints with explicit grants. Optional raw `mcp-stdio` has broader reach. | Validate the graph and recovery across live hosts, including a disconnect during retirement. |
| `a2a://` | Exchange tasks using the Agent Card and bind existing service handles to manual team assignments. | Verify externally reported worker capabilities. Reconnect to the same task after a lost response without resending the prompt. |
| `acp://` | Discover supervisors. The plugin cannot yet attach to one. | Attach to one authorized existing session, disconnect while a permission is pending, replay events and resolve it once. |
| `inference://` | Discover private model services. Sessions do not use them ([ADR-0010](../adr/0010-machine-native-providers.md)). | None. |
| `egress://` | Discover destination hostnames and verified provider labels. No destination calls. | Read one pull request through a policy-assigned broker. Prove that the wrong peer, repository, method and path are denied before reaching a stub upstream. |

Use `mesh_discover_peers` or `mesh.peers` with `{"type":"egress","labels":{"team":"ops"}}` to find advertised destinations on matching hosts. The Mesh screen also lists them. A valid empty catalog is ordinary. A rejected type query, malformed destination or failed evidence check clears the entire snapshot. This requires a compatible node on each Paseo host. Discovery never probes a destination or receives its credential.

## Recommended order

### 1. Build the team graph on existing task records (#18)

Start with two Paseo workers and the existing MCP and A2A paths. Show delegation and prerequisite edges separately. Pi can be assigned QA through a host that confirms support. Block QA until the implementation result is verified. On disconnect, preserve the current owner and last confirmed event. Use the same accessible list on narrow screens.

Use the [router][router] for private reachability, NAT traversal, relays and the service directory. Keep the mesh peer ID as the machine identity across route changes. Use the control plane for enrollment, signed labels, roles and revocation. Local policy can still veto a request. A label match narrows discovery. At dispatch, enforce required labels through node policy or `X-Mesh-Required-Labels` on supported routes and recheck authorization for the selected destination.

The current [task credential exchange](design.md#peer-bound-task-credentials) requires the peer-binding patch and seals a short-lived credential for a target peer, service and MCP tool or A2A methods. [Upstream attenuation][tar] supports at most eight appended blocks. A sealed credential cannot be extended. For nested work, require explicit delegation authority and intersect child scope with parent limits and local policy. Refuse a child if those limits cannot be enforced. Never pass the lead's token to the worker.

### 2. Recover work safely (#19), then add ACP as another source of events

Keep checkpoint, attempt and approval history in the existing task model. For a devbox without Paseo, evaluate a separate [ACP supervisor][acp] connection within the private mesh. Require an authorized principal, pinned workspace root and the supervisor's pairing policy. ACP pairing and native Paseo host pairing grant different access. Keep supervisor startup and pairing codes out of agent tools. Upstream detects Antigravity, Claude, Codex and Gemini. Verify a compatible adapter before offering Pi over ACP.

| Observation | Safe action |
| --- | --- |
| The client slept and the same supervisor session is live | Reattach with the last applied sequence (`sessionId`, `afterSeq`). Deduplicate replay by session and sequence. Reconcile a held prompt against current state before allowing an answer. |
| Only discovery or transport was lost | Show stale state and query the original owner. Block replacement while the old writer may still be active. |
| The supervisor restarted | Its [store marks prior active sessions exited][store] and retains history. Review the checkpoint, verify the old writer has stopped or been fenced, reconcile uncertain external actions and require confirmation for a new attempt. |
| The only copy of the work is on a lost machine | Show the last verified portable copy, if any. Without one, report what cannot be recovered. Never claim that event replay restored project files. |

### 3. Give agents narrow access to external systems

Start with a named, read-only operation against a test repository. The [control plane assigns egress destinations][egress]. The serving node holds the secret or obtains short-lived cloud credentials from a configured broker. Keep this out of generated bridge YAML. Bind the task to the exact broker peer, destination, method and permitted resource. Reject caller-selected URLs, credentials and redirects. Record a sanitized decision and operation ID. A failed policy check ends the operation without a direct internet retry.

Keep named TCP forwarding and opaque CONNECT tunnels separate. HTTP path restrictions require visibility into the HTTP request. Operators can add inspection via external processors or cloud policy where supported. The plugin should never expose a general tunnel as a substitute for a scoped operation.

### 4. Explain model choices and spend

Models and usage come from each worker's own provider reports ([ADR-0010](../adr/0010-machine-native-providers.md)). Keep requested and observed models separate and leave unreported values unknown. Never read the node's SQLite files directly or expose raw session metadata.

## Where the rest of the toolkit fits

| Operator or platform capability | Integration boundary |
| --- | --- |
| Node, control plane, router, console and [all-in-one deployment][one] | Reuse existing services. Operators choose interactive OIDC, workload identity, metadata or bootstrap enrollment and manage trust and revocation. Use disposable deployments for integration tests. Keep infrastructure provisioning, public tunnels and enrollment secrets outside Paseo. |
| [Native SDKs][sdks] | Prefer the installed node for Paseo so it retains the enrolled identity and operator policy. Evaluate TypeScript or Python for independent client tools and Go for an embedded service. A second embedded peer would require its own identity and lifecycle. |
| [Enterprise policy][policy] and [node APIs][api] | Envoy authorization and body inspection, Istio, agentgateway, kgateway, OAuth exchange and revocation belong at managed enforcement points. Exercise the same denial cases when deploying on Kubernetes, Cloud Run or Codespaces. |
| Audit and diagnostics | Correlate sanitized task and attempt IDs with mesh audit records. Protect Prometheus, debug routes and evidence documents on the operator side. Send only allowlisted fields to Paseo. Never include raw tokens, prompts or workspace paths in telemetry. |
| [Preview integrations][preview] | Evaluate network-isolated Kubernetes, OpenShell or Docker workers separately. Test browser peers through Agent Mesh Connect and Android clients with disposable identities. Existing Paseo mobile users can follow their host without enrolling a browser peer. |

## Distributed team state: what can we reuse?

**Source review, not a partition test.** At [the pinned revision][upstream], Google AgentMesh can connect replicas but does not expose a general multi-writer store or synchronization protocol that satisfies [ADR-0007](../adr/0007-distributed-team-state.md). No LLM gateway wrapping is needed to exchange records.

| Upstream mechanism | Reuse or limit |
| --- | --- |
| [Discovery and authenticated proxy][peer-proxy] | Find a peer service and exchange requests over an authenticated stream. MCP and A2A can carry changes, but neither node proxy queues them for offline recipients. Verify team membership, record scope and export permissions separately; service discovery is not a list of authorized replicas. |
| [Replicated directory][directory-proto] | Routers replicate expiring peer and service announcements. Even [signed ingress documents][ingress-docs] are read-only metadata under one publisher's peer key, not private team history. Keep team data out of the directory. |
| [Mesh events][mesh-events] and [GossipSub validation][event-check] | Ban, key rotation and policy events require control-plane signatures. [Gossip has no replay][gossip-pull]; it prompts a control-plane refresh rather than delivering missed peer edits. [SDK sync][sdk-sync] refreshes trust state, not application records. |
| [ACP replay][acp-log] | A supervisor persists session events and supports cursor-based replay, but [prunes history][acp-prune]. A session cursor cannot identify concurrent edits from independent team writers. |
| [Control-plane store][cp-store] and [local protected runs](../../packages/mesh-core/src/tasks/replica.ts) | The former stores control-plane state. The latter protects a run under one decision authority. Neither reconciles independent team edits. |

**Gap exposed by the [acceptance scenario](../specs/mesh-team-redesign.md#continuity-checks) (AC10).** With the origin offline, B and C need durable local writes. After reconnecting they must identify missing changes, exchange only authorized records, ignore duplicates and converge regardless of delivery order. Both independent edits must survive; competing assignments must remain visible as a conflict, not become two execution grants. Upstream can carry that exchange but does not define these rules.

**Suggested first check, not a protocol decision:** Have B and C synchronize directly through a peer service while the origin stays offline. Restart one writer before synchronization and replay changes twice in reverse order. Compare both views and confirm neither proposal triggered execution. This tests durability, reconciliation and the [execution boundary](../adr/0005-exclusive-coordinator-succession.md) without selecting a replication library.

## Node IP & interface-change resilience (#85)

**Upstream `v0.4.0` (`go-libp2p v0.51.0`) behavior observed live and in source:**

- **Startup-only listeners:** `agentmesh-node` passes `--listen` to `libp2p.ListenAddrStrings` only at process startup. Wildcard binds (`0.0.0.0` / `::`) keep accepting traffic across interface changes, whereas a concrete IP `--listen` or non-loopback HTTP sidecar `--bind-addr` fails permanently once that IP disappears.
- **No OS interface-change watcher (`1m` cache lag):** `go-libp2p` `BasicHost` does not subscribe to OS interface/route events; it caches `manet.InterfaceMultiaddrs()` with a `1m` TTL and recomputes every `5s`.
- **Delayed directory reprovide vs. static startup log:** [`internal/node/node.go:1185`][addr-reprovide] subscribes to `EvtLocalAddressesUpdated` and triggers a `2s`-debounced `Directory` reprovide, but only once `BasicHost` refreshes. The startup `Listening on:` log line is a one-time snapshot and is never updated; inspect live addresses and router/relay status via `agentmesh-node debug network-info` (`/debug/network-info`) and `agentmesh-node debug mesh-info` (`/debug/mesh-info`).
- **Live finding — default `--announce-private=true` advertises stale private/virtual IPs:** Verified live on stock `v0.4.0`, even with `--reachability private`, default `--announce-private=true` publishes all LAN (`RFC 1918` / `ULA`), VPN (`utun*`), CGNAT (`RFC 6598`), and local proxy virtual interface IPs alongside `/p2p-circuit`, adding unreachable dial targets across network switches until cache/DHT TTLs expire or `--monitor-interval` restarts the path.

**Recommended stock `v0.4.0` flags for roaming / hotspot / VPN nodes:** run under process supervision with `--listen /ip4/0.0.0.0/udp/0/quic-v1 --listen /ip4/0.0.0.0/tcp/0`, `--bind-addr ""` (Unix socket) or loopback `127.0.0.1:<port>`, `--reachability private`, `--announce-private=false` (so stale LAN/`utun*`/virtual IPs are not advertised; keep `true` only on static direct-LAN meshes), and `--monitor-interval 15s`.

**Issue [`#85`](https://github.com/yaurora/agentmesh/issues/85) two-track resilience scope:**

- **Track A — Local detection & fast recovery (*implemented and locally verified; live roaming pending*):** Implemented and verified locally (`npm run typecheck` exit `0`, `460/460` repository tests via Seam 1/2 harnesses) across `@agentmesh/core` (`AgentMeshClient` adaptive backoff, `os.networkInterfaces()` fingerprint watcher, throttled `/debug/network-info` and `/debug/mesh-info` inspection, zero-raw-IP `analyzeNodeNetwork`/`diagnoseNode`), `@agentmesh/anchor` (`node-resilient.sh` supervisor wrapper template), and `@agentmesh/paseo` (`nodeNetwork` event stream, Cockpit warning banner, `doctorRpc`, and zero-reload `unready -> ready` Bridge recovery). **Live two-Mac Wi-Fi/hotspot/VPN switch verification remains pending.**
- **Track B — Optional self-maintained fork patch specification:** We will **not** file upstream requests or PRs to Google. Optional kernel-level OS interface-watcher Go patches belong on a self-maintained GitHub fork using a distinct repository name that avoids both colliding with `yaurora/agentmesh` and mirroring the upstream `google/agentmesh` name (for example `yaurora/agentmesh-runtime` or `yaurora/agentmesh-node`) as specified in [`fork-ip-change-design.md`](fork-ip-change-design.md), while keeping `@agentmesh/core`, `@agentmesh/anchor`, and `@agentmesh/paseo` 100% compatible with stock `google/agentmesh` `v0.4.0`.

## Evidence and limits

Project tests use the in-process node and Paseo harness for discovery, status filtering and compact and wide rendering. Targeted upstream Go tests exercised service parsing, ACP replay and permissions, egress assignment, credential injection and disconnected gateway denial. The supervisor restart behavior comes from source inspection, and stock `v0.4.0` private/virtual IP advertisement (`--announce-private=true`) was observed live during network-switch diagnostics. Issue `#85` Track A local IP-change self-healing is implemented and locally verified (`npm run typecheck` exit `0`, `460/460` Seam 1/2 repository tests), while live two-Mac Wi-Fi/hotspot/VPN switch verification remains pending. Live ACP attachment, external API access, enterprise deployments and preview clients remain unverified in Paseo. See [release evidence](design.md#two-mac-release-checks-for-17) for the separate two-machine checks.

[gossip-pull]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/controlplane_sync.go#L35-L47
[peer-proxy]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/node-api.md#L315-L345
[directory-proto]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/api/agentmesh.proto#L261-L299
[ingress-docs]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/guides/external-ingress.md#L235-L251
[mesh-events]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/api/agentmesh.proto#L52-L66
[event-check]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/node.go#L2588-L2603
[sdk-sync]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/sdk/README.md#L540-L550
[acp-log]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/acp/store.go#L51-L53
[acp-prune]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/acp/store.go#L511-L518
[cp-store]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/storage/storage.go#L221-L235
[upstream]: https://github.com/google/agentmesh/tree/2cd63a2940231ab78ecb3b906af96bb149bce935
[catalog]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/node.go#L3043-L3104
[api]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/node-api.md
[types]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/api/network.go#L386-L414
[router]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/router.md
[tar]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/api/tar.go#L35-L37
[acp]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/guides/acp.md
[store]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/acp/store.go#L310-L329
[egress]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/guides/egress-destinations.md
[one]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/agentmesh-one.md
[sdks]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/guides/native-sdks.md
[policy]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/reference/policy.md
[preview]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/site/content/docs/preview/_index.md
[addr-reprovide]: https://github.com/google/agentmesh/blob/2cd63a2940231ab78ecb3b906af96bb149bce935/internal/node/node.go#L1185
