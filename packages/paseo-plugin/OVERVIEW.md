Agent Mesh Bridge connects Paseo to other machines enrolled in Google Agent Mesh. The Agent Mesh screen shows machines, verified labels, available services and delegated work. Agents can inspect shared projects, request a worktree and follow the remote task from the originating conversation.

## How it works

Mesh opens on Overview. Use Teams to manage members and Machines to inspect connections. Open Mesh tasks in the workspace Explorer for project work. The optional Delivery Anchor starts disabled. Once configured, Overview shows goals, worker activity, verification evidence and requests for operator review. This Git preview still needs live multi-machine and human visual acceptance for the new Cockpit workflows. The screenshots show discovery and task views.

The plugin talks to the local mesh node. The node routes requests to a peer, where a loopback bridge checks a private bearer token and admits only machines its owner accepted. Each machine reaches only the projects shared with it. The remote Paseo daemon runs delegated work. Requests for permission return to the caller for review.

The Mesh screen lists egress destinations for discovery only. Seeing a hostname grants no access.

Teams keeps Plan, Live and Result together. Review scheduled plans before releasing ready tasks. In Live, select a worker to inspect reported progress, recent shared replies, requests and available model usage. In Result, review the checks and authorized committed changes for the exact candidate. Reviewing evidence grants no publication rights.

Checkpoint recovery is off by default. A portable mapping allows source files to leave the worker. Configure matching grants only for trusted peers and repositories. Confirm a replacement only after checking that the original worker stopped and reconciling any external actions.

## Setup

On Paseo 0.21.3 or later, select your host and open **Settings → Plugins**. Enable plugins, enter `https://github.com/yaurora/agentmesh.git` in **Plugin source** and choose **Install plugin**. Only approve code you trust to run on that host. Your project can use any repository host.

For each upgrade, review the change under **Settings → Plugins** on that host. Approve it there or decline to keep your existing build. Updating in place keeps settings and project grants. **Advanced → Check for updates** in Agent Mesh settings shows the installed and offered Git revisions separately from the running build’s source revision. If the check says **unknown**, reconnect and check the Git source in Paseo.

On an Apple Silicon Mac with no existing node configuration, the plugin automatically downloads and verifies the Google AgentMesh v0.4.0 runtime. It starts a private network on this computer and keeps its identity across plugin reloads. **LOCAL ONLY** means the local node is ready and no remote work has been enabled. Two separate private networks do not automatically connect.

The plugin adds mesh tools and discovery instructions to eligible agent sessions. Installation grants no project access and publishes no remote execution service. Use **Settings → Advanced → Run checks** to see the connection state.

### Existing networks and other platforms

Existing node settings take precedence. On macOS the plugin also recognizes the previous dedicated Paseo profile when it can verify the existing service and token binding. If the external node rejects a changed network address, the plugin preserves its identity and waits for that node to reconnect. The plugin leaves external processes and credentials under their current owner’s control. If the existing network is unavailable, the plugin reports the problem and keeps the selected network. Other platforms still require an enrolled external node.

On macOS, Agent Mesh automatically restores a missing local bridge token for a stopped, unmanaged Apple Silicon follower or a stopped node managed by the verified dedicated Paseo LaunchAgent, without taking over that job. It keeps the same identity and project access. If verification fails, **Settings → Advanced → Run checks** lists the specific check that needs attention. If the plugin cannot save the token, check the plugin folder permissions and use **Settings → Restore bridge token** to retry.

The Delivery Anchor uses stock Agent Mesh v0.4.0. Legacy MCP and A2A task delegation requires the peer binding extension on both nodes. An incompatible token exchange stops delegation. External integrations use a loopback bridge on 127.0.0.1:6780 by default. Keep its token private and leave remote services and pairing off until both nodes have passed the identity and bearer checks.

On macOS and Linux the default connection uses an owner-only Unix socket. Windows uses loopback mutual TLS with a trusted CA, client certificate, private key and api-token file. Restrict those files to the daemon account. The node and plugin must use matching ports.

Raw MCP access and native host pairing are optional. Agents run on each machine's own signed-in providers. Pairing gives native access to the other Paseo host. Enable it only for trusted peers.

## Data and limits

When Mesh opens, connected hosts in the same Paseo app can exchange peer and server IDs, host labels and service names for discovery. This exchange excludes credentials and pairing links.

Prompts, tool results, task summaries, permission requests and Git information may travel to the selected peer and the configured agent providers. The daemon keeps task records locally. Never put credentials in prompts, service descriptions or project labels.

Remote actions require a ready mesh and a trusted caller identity at the receiving bridge. A node that does not forward verified caller identity cannot authorize those actions. Discovery alone grants no project access.

In Machines, select another machine and choose **Connect**. Pick **Ask before each task** or **Run tasks without asking**, and optionally share projects. The other owner gets a notification and accepts or declines. Accepting can share their projects too, and projects with the same Git repository are preselected. The trust level applies in both directions. Each pair of machines keeps its own list of shared projects.

**Run tasks without asking** starts Codex with Full Access in shared projects. Full Access removes per-tool prompts, and its commands can reach files outside that project and the network. Either owner can lower the level, change their shared projects or disconnect at any time. Raising the level needs a new connection. Disconnecting blocks new tasks. Stop existing workers separately.

Connecting machines requires membership in the same mesh and approval for the work they will share.
