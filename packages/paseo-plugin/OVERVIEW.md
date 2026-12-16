Agent Mesh Bridge connects Paseo to other machines enrolled in Google Agent Mesh. The Agent Mesh screen shows machines, verified labels, available services and delegated work. Agents can inspect shared projects, request a worktree and follow the remote task from the originating conversation.

## How it works

The plugin talks to the local mesh node. The node routes requests to a peer, where a loopback bridge checks a private bearer token and admits only machines its owner accepted. Each machine reaches only the projects shared with it. The remote Paseo daemon runs delegated work. Requests for permission return to the caller for review.

The Mesh screen lists egress destinations for discovery only. Seeing a hostname grants no access. When the gateway reports them, the screen shows organization restrictions and counts of visible providers and mesh models. These describe the host and cannot confirm which model handled an agent's request.

Teams keeps Plan, Live and Result together. Review scheduled plans before releasing ready tasks. In Live, select a worker to inspect reported progress, recent shared replies, requests and available model usage. In Result, review the checks and authorized committed changes for the exact candidate. Manual evidence and project lessons stay local. Release previews publish nothing.

Checkpoint recovery is off by default. A portable mapping allows source files to leave the worker. Configure matching grants only for trusted peers and repositories. Confirm a replacement only after checking that the original worker stopped and reconciling any external actions.

## Setup

Use Paseo 0.21.3 or later and an enrolled agentmesh-node on each machine. Task delegation requires the peer binding extension on the issuing and serving nodes. The repository includes the node patch and build instructions. An incompatible token exchange stops delegation. Check the generated service definitions against the node configuration and run Doctor. Keep the bridge token file private.

On macOS and Linux the default connection uses an owner-only Unix socket. Windows uses loopback mutual TLS with a trusted CA, client certificate, private key and api-token file. Restrict those files to the daemon account. The node and plugin must use matching ports.

Gateway wrapping, raw MCP access and native host pairing are optional. If sessions must depend on the launch wrapper, mark the plugin as required with `paseo plugin require agentmesh`. Wrapped Codex sessions require the repository’s Codex routing patch. Check that `agentmesh-node wrap --version` reports `wrap version codex-responses-v1` on the launching host. Wrapping routes inference and does not isolate general network traffic. Pairing gives native access to the other Paseo host. Enable it only for trusted peers.

## Data and limits

Prompts, tool results, task summaries, permission requests and Git information may travel to the selected peer and the configured agent providers. The daemon keeps task records locally. Never put credentials in prompts, service descriptions or project labels.

Remote actions require a ready mesh and a trusted caller identity at the receiving bridge. A node that does not forward verified caller identity cannot authorize those actions. Discovery alone grants no project access.

In Machines, select another machine and choose **Connect**. Pick **Ask before each task** or **Run tasks without asking**, and optionally share projects. The other owner gets a notification and accepts or declines. Accepting can share their projects too, and projects with the same Git repository are preselected. The trust level applies in both directions. Each pair of machines keeps its own list of shared projects.

**Run tasks without asking** starts Codex with Full Access in shared projects. Full Access removes per-tool prompts, and its commands can reach files outside that project and the network. Either owner can lower the level, change their shared projects or disconnect at any time. Raising the level needs a new connection. Disconnecting blocks new tasks. Stop existing workers separately.

Joining the mesh is still a separate step that your mesh administrator completes.
