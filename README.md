# Agent Mesh Bridge (`agentmesh`)

**Paseo Native is the default.** Agent Mesh uses the open Paseo app and the selected daemon’s Connected Hosts on Windows, Linux, Docker and macOS. [Google AgentMesh](https://github.com/google/agentmesh) is an optional network for existing node, MCP and A2A integrations. See [ADR-0016](docs/adr/0016-paseo-native-mesh-and-agent-teams.md).

Agent Mesh discovers eligible machines, runs authorized tasks and returns results even when work needs to move between hosts. Teams are optional. [Product scope](docs/adr/0013-mesh-product-boundary.md) assigns project knowledge and SDLC decisions to SpecWeft. Mesh works independently.

**Paseo Native discovery.** Open **Overview** or **Machines** once. The plugin automatically includes configured App hosts, reads online hosts’ capabilities over existing connections and merges matching daemon entries by server ID. **App connected** is a foreground connection. **Daemon linked** identifies a saved route on the selected daemon, whose status may differ. MCP discovery lists the daemon directory only. Neither connection grants repository access or execution. [PN-01–04](docs/specs/paseo-native-mesh.md) separates local discovery evidence from the planned repository registry, automatic cloning and team delegation.

The [final Pulse Mesh design](docs/design/README.md) is the UI source of truth. Open **Mesh tasks** in Paseo Explorer to inspect work in the current workspace.

**Continuity today.** The [two-Mac test](docs/architecture/design.md#step-1d-live-two-mac-chaos-evidence-2026-12-17) demonstrated automatic worker takeover while the Delivery Anchor remained online. The current Anchor holds the authoritative task record and Git milestones. Losing its host blocks automatic reassignment. The [decentralization goal](docs/adr/0012-delivery-anchor-and-autonomous-failover.md) includes losing the machine that created the network and stored progress.

The [local recovery experiment](docs/architecture/design.md#47-first-use-zero-terminal-onboarding--p0-first-boundaries-target) separates restoring progress from taking ownership. A second peer can restore a signed checkpoint while the Anchor is offline. A restore receipt alone grants no execution or publication rights.

The mid-run experiment protects one isolated coding task. Each milestone automatically goes to a designated replica. If the producer and Anchor disappear, a preauthorized successor can continue once the lease and grace period have elapsed. It needs the latest confirmed checkpoint, a trusted route, current eligibility and a majority decision. The four peers and the simulated decision stores run on one Mac. The replica must survive. The installed plugin still depends on its Anchor.

> **Development status** — The workspace includes discovery, MCP and A2A delegation, task tracking, permission forwarding, native pairing and standalone packaging. Local contract tests use simulated hosts. [Two Macs on one LAN](docs/architecture/design.md#two-mac-relay-validation) passed the #3 transport and Paseo prompt checks via a router relay. [Release checks (#17)](docs/architecture/design.md#two-mac-release-checks-for-17) confirmed live delegation, remote permission denial, wakeups, A2A and native relay pairing. Direct Tailscale pairing, human visual sign-off, separate-NAT validation and live Windows ACL checks remain open.
>
> **Legacy MCP and A2A delegation requires the [peer-binding patch](docs/architecture/design.md#peer-bound-task-credentials)** on the issuing and serving nodes. Stock discovery remains available. The pinned stock node rejects the new task token request, so delegated MCP and A2A calls stop before dispatch.
>
> **Before exposing remote execution or pairing**, verify on a real mesh that the node authenticates both backend routes, strips any caller-supplied `X-Peer-Id` and forwards only the authenticated peer ID. The backend bearer proves access to the local bridge. It cannot identify an individual remote peer. Until verified, keep the bridge unpublished, project access empty and pairing off.

Use the [two-machine validation runbook](docs/runbooks/m0.md) for #3. The isolated probe records MCP and A2A transport checks without exposing the plugin. Paseo 0.21.3 uses `/mcp/agents` for the built-in smoke test. The plugin serves its own `/mcp`.

## Install Agent Mesh Bridge from Git

**First launch.** Install and enable the plugin in Paseo. Open **Overview** or **Machines** to see this daemon and the hosts it knows. **Settings → Advanced → Run checks** reads the Paseo directory. An empty host list is valid. No extra daemon, Google download, credentials, sidecar container or exposed port is required. Foreground visibility alone does not enable background work or grant repository access.

**Google AgentMesh is optional.** Use **Settings → Advanced → Google AgentMesh** to enable or disable the integration. Existing explicit node settings, `AGENTMESH_DATA_DIR`, raw Mesh MCP or an enabled Anchor keep it active until switched off. A saved directory alone does not activate it. Turning it off preserves the files.

**Upgrading a Mac using Google AgentMesh.** On Apple Silicon, the plugin can restart a [previously enrolled Paseo node](docs/architecture/design.md#persistent-two-mac-discovery) when its login service is gone. This applies to the dedicated, automatically detected profile on a computer that connects to a separate Hub. The plugin verifies the saved binding and certificate, keeps the original identity and permissions, and retries if the original network is offline. Explicitly configured nodes remain externally managed.

**First install.** In Paseo 0.21.3 or later, select the host where Agent Mesh should run. Open **Settings → Plugins**, enable plugins, paste `https://github.com/yaurora/agentmesh.git` into **Plugin source** and select **Install plugin**. Review the source before trusting it. Plugin code runs on that host. Your projects can live anywhere.

**Update in place.** On each host, open **Settings → Plugins** and check Agent Mesh for updates. Review the change and approve or decline it. Keep the existing installation to retain settings and project grants. Once the new settings screen is installed, **Agent Mesh settings → Advanced → Check for updates** shows the installed and offered Git revisions and the running build’s source revision. Source and distribution IDs come from different branches. If a check fails, reconnect and check again.

The equivalent [Paseo CLI](https://paseo.sh/docs/plugins.md) commands run on the target host.

```sh
# First install
paseo plugin install https://github.com/yaurora/agentmesh.git
# Later updates
paseo plugin update agentmesh --check
paseo plugin update agentmesh
paseo plugin ls agentmesh
```

Every push to `main` automatically starts the [release checks](docs/architecture/design.md#standalone-packaging). Only `main` can publish. When the checks pass for its current tip, [GitHub Actions](.github/workflows/publish-paseo.yml) updates the standalone package on the default `paseo-plugin` branch. The same URL serves every release.

Use **Mesh → Settings → Advanced → Run checks** to verify the connection.

## Team runs in local builds

Ask a lead agent to use `mesh_recommend_workers` and `mesh_plan_run`. For a manual assignment, pass the returned run ID, task ID and revision to `mesh_spawn_task`. For a scheduled plan, review the exact requirements, providers, projects and base commits under **Team runs**. Approve it and choose **Release ready tasks** for each batch. The Team, Machines and Dependencies views separate roles, confirmed providers and prerequisites. Workers report milestones with `mesh_report_progress`.

A disconnect preserves the current owner. To enable checkpoint recovery, configure **Approved recovery mappings** on both hosts. For example, the lead uses `worker:alpha:app:local` and the worker uses `lead:alpha:app:local`, substituting real peer IDs, the worker's allowed project ID and the same repository identifier. Use `portable` only when authorized to transfer source files. Select the attempt to request a checkpoint. After a confirmed failure, review the destination and reconcile external effects before confirming a replacement. See [recovery limits](docs/architecture/design.md#42-durable-task-correlation-meshtaskrecord).

In **Teams**, switch between **Plan**, **Live** and **Result**. Select a worker in Live to review shared replies, model usage or recovery. Open **View changes** in Result to review the exact Git candidate. See [what these views can verify](docs/architecture/design.md#reviewing-a-run-in-paseo). Local builds support manual evidence review against the tested revision. [Host integration limits](docs/architecture/design.md#43-distributed-software-delivery) describe the remaining work before live delivery.

## Local development

With Node.js 22.18+ and npm, run the following from the repository root. Tests use temporary Unix sockets and loopback listeners without a live mesh or Paseo daemon.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

### Optional Google AgentMesh integration

On Apple Silicon macOS, run `node scripts/managed-first-use.mjs /absolute/path/to/extracted-binaries` after the build to test the opted-in Google runtime, identity preservation and shutdown with a verified local cache. The directory must contain stock v0.4.0 `agentmesh-one` and `agentmesh-node`.

For the separate recovery experiment, run `node scripts/first-use.mjs /absolute/path/to/agentmesh_Darwin_arm64.tar.gz`. It checks the pinned stock v0.4.0 archive digest before extraction, uses disposable peers and removes its lab directory on exit. Inspect `ownerLoss` for takeover with the Anchor online, `anchorLoss` for the failed online read, `replica` for offline restoration and `midRun` for continuation after losing the Anchor during a task.

`npm run build` emits the core package. Create an `AgentMeshClient` with `{ dataDir }` for the platform default or `{ dataDir, transport: "tcp", port: 8080 }` for loopback mTLS. Use `await client.refresh()` for one refresh or `client.start()` and `client.stop()` for polling. Read `client.snapshot()` synchronously. A ready snapshot includes local identity and peer labels on both transports.

The optional Windows node defaults to loopback mTLS. Configure the node with its server certificate, server key, trusted client CA and API token. Supply `mesh-ca.pem`, `mesh-client.pem`, `mesh-client-key.pem` and `api-token` in the client's data directory. See [file permissions and listener requirements](docs/architecture/design.md#31-local-agentmesh-node-client-agentmeshclient). Tests generate their own temporary credentials.

The plugin reads the daemon's `AGENTMESH_DATA_DIR` or the platform's default `agentmesh` configuration directory. The host settings can override the platform transport and node data directory. Run `npm run build` before running a single Seam 2 test with `node --test test/paseo/server.test.mjs` or `node --test test/paseo/client.test.mjs`. Use `npm run package:paseo` to stage a standalone plugin in `dist/paseo/`. Its server bundle contains the core and runtime dependencies. Check the staged package locally with `(cd dist/paseo && npm ci --omit=dev --ignore-scripts && npm pack --dry-run --ignore-scripts)`. The workspace source directory still needs monorepo dependencies.

If the active installation points at `dist/paseo`, do not overwrite it for testing. Stage into an empty directory outside the checkout with `npm run package:paseo -- /absolute/path/to/candidate` and [verify the running build](docs/architecture/design.md#standalone-packaging) against that candidate. Run `npm run acceptance -- PL-02:core PL-02:paseo` for the [executable discovery examples](docs/specs/acceptance.md); the report separates simulated results from untested live evidence. Run `npm run acceptance -- UI-01:paseo UI-02:paseo UI-07:paseo UI-08:paseo` to check the [approved UI targets](docs/specs/acceptance.md#pulse-mesh) against the plugin. A mismatch fails that gate.

In Paseo's **Agent Mesh** settings, save the host settings and use Doctor to check binaries, connectivity and static service configuration. The generated YAML maps `mcp://paseo` and `a2a://paseo-a2a` to `http://127.0.0.1:6780/mcp` and `/a2a`. Merge the two entries into the node's existing services only after the trust checks above. Both use `target_auth_path` pointing to `$PASEO_HOME/plugins/agentmesh/bridge.token` (default home `~/.paseo`). Keep the token private. See [service publication](docs/architecture/design.md#32-static-service-publication-agentmesh-nodeyaml) for details.

Raw MCP injection is opt-in. Follow the [pinned build steps](docs/architecture/design.md#peer-bound-task-credentials) and point Mesh settings at the resulting binary. Agents run on each machine's own providers; the LLM gateway wrap was removed under [ADR-0010](docs/adr/0010-machine-native-providers.md).

## What this project builds

1. **Reusable Mesh Core (`@agentmesh/core`)** — Host-agnostic client for `agentmesh-node` (`agentmesh.sock` / TCP), peer/service discovery, bidirectional **A2A 1.0** + **MCP** bridge servers, durable async task tracking, completion callbacks, and a `HostRuntimeAdapter` contract.
2. **Paseo Plugin (`@agentmesh/paseo`)** uses the authenticated host directory. The optional Google integration also supports the following features.
   - Injects mesh tools (`defineAgentTool`) and optional `agentmesh-node mcp-stdio` via `agent.open.before`.
   - Exposes local Paseo projects, worktrees, and agents over `a2a://` and `mcp://` with async completion wakeups and permission forwarding.
   - Adds a cross-platform **Mesh** screen and peer topology UI (Desktop, Web, Mobile).
   - Supports **hybrid native Paseo host pairing** over Tailscale or Paseo's E2EE relay (`paseo.hosts.add`) via a policy-gated mesh handshake.
3. **Future Adapters (v2+)** — An Orca `trusted-worker` adapter (`@agentmesh/orca`) and standalone CLI adapters built on the same `HostRuntimeAdapter` seam.

To find advertised egress destinations, use `mesh_discover_peers` with `{"type":"egress"}`. The Mesh screen lists destination hostnames for discovery only. Use a node that accepts all five service types. A rejected catalog query clears the snapshot.

## Documentation map

- [End-to-end product specifications](docs/specs/mesh/README.md) — Follow a project from first enrollment to verified delivery. Each module describes its handoff, failure behavior and acceptance checks. These are targets. See the [acceptance index](docs/specs/acceptance.md) for evidence requirements.

- [Remote Git design and SDK evidence](docs/architecture/owner-workflow.md#proposed-target-scoped-remote-git-design-adr-0016--pn-02) — How the selected host would prepare its own checkout and which headless operations still need verification.

- [Implementation gaps at `0d319bc`](docs/architecture/implementation-gaps.md) — Source, harness and release evidence by acceptance criterion.

- [Product acceptance criteria and traceability](docs/specs/acceptance.md) — Existing requirements and stories mapped to [Gherkin scenarios](docs/specs/bdd/) and independent evidence gates.

- [Persistent agent teams](docs/specs/agent-teams.md) — Target design for teams across the machines in one Paseo app, with placement, repositories, file exchange and machine-native providers.
- [Distributed team state](docs/specs/distributed-team-state.md) — Offline updates, replica reconciliation and protected execution boundaries.
- [Agent Mesh redesign](docs/specs/mesh-team-redesign.md) — Product experience, handoff requirements and live acceptance criteria for worker, lead and coordinator loss.
- [Agent Mesh capability map](docs/architecture/agentmesh-capabilities.md) — Plugin coverage, operator responsibilities and next integration opportunities.

- [Live agent team graph](docs/specs/live-agent-team-graph.md) and [interrupted task recovery](docs/specs/interrupted-task-recovery.md) — Post-release specifications [#18](https://github.com/yaurora/agentmesh/issues/18) and [#19](https://github.com/yaurora/agentmesh/issues/19).
- [Distributed software delivery](docs/architecture/design.md#43-distributed-software-delivery) — Post-release designs in dependency order.
  - [Planning and staffing](docs/specs/sdlc-planning-and-staffing.md) ([#20](https://github.com/yaurora/agentmesh/issues/20))
  - [Quality gates](docs/specs/sdlc-quality-gates.md) ([#21](https://github.com/yaurora/agentmesh/issues/21))
- [Product Requirements Document (PRD)](docs/product/prd.md) — Goals, non-goals, user journeys, functional/non-functional requirements, and phased milestones.
- [Architecture & Technical Design](docs/architecture/design.md) — System topology, wire protocols, `HostRuntimeAdapter` contracts, Paseo plugin wiring, failure modes, and security model.
- [Architecture Decision Records](docs/adr/)
  - [ADR-0001: Reusable Mesh Core & HostRuntimeAdapter Boundary](docs/adr/0001-reusable-mesh-core-and-adapter-boundary.md)
  - [ADR-0002: Dual-Protocol A2A 1.0 + MCP over Agent Mesh](docs/adr/0002-dual-protocol-a2a-and-mcp-over-agentmesh.md)
  - [ADR-0003: Hybrid Native Paseo Host Pairing over Tailscale & Relay](docs/adr/0003-hybrid-paseo-host-pairing-over-tailscale-and-relay.md)
  - [ADR-0004: One discovery contract across daemon platforms](docs/adr/0004-cross-platform-discovery.md)
  - [ADR-0005 — Exclusive coordinator succession](docs/adr/0005-exclusive-coordinator-succession.md)
  - [ADR-0006 — Consent-based machine connections](docs/adr/0006-consent-based-machine-connections.md)
  - [ADR-0007 — Fully distributed multi-writer team state](docs/adr/0007-distributed-team-state.md)
  - [ADR-0008 — Persistent agent teams across machines](docs/adr/0008-persistent-agent-teams.md)
  - [ADR-0009 — Machines introduced by the Paseo app](docs/adr/0009-app-introduced-machines.md)
  - [ADR-0010 — Run agents on each machine's own providers](docs/adr/0010-machine-native-providers.md)
  - [ADR-0011 — Hub-free collaboration through Paseo (rejected / superseded by ADR-0012)](docs/adr/0011-hub-free-paseo-collaboration.md)
  - [ADR-0012 — Delivery Anchor and autonomous lease-fenced failover](docs/adr/0012-delivery-anchor-and-autonomous-failover.md)
  - [ADR-0013 — Distributed execution scope](docs/adr/0013-mesh-product-boundary.md)
  - [ADR-0016 — Paseo-native discovery, repositories and teams](docs/adr/0016-paseo-native-mesh-and-agent-teams.md)
- [Agent Context (`AGENTS.md`)](AGENTS.md) — Repo navigation and working rules for coding agents (Antigravity, Codex).
