Agent Mesh verifies peer-to-peer connectivity across your Paseo Connected Hosts, flags single points of failure, and inspects ready agent capabilities.

## What it does

- Reads the selected daemon's saved Connected Hosts and, on each online linked peer, verifies its own host directory (`hosts.list()`) using a single scoped Paseo client within a 5-second timeout.
- Builds the real directed N x N link matrix (`from -> to`) and classifies each link as `tailscale`, `direct`, `relay`, `missing`, `disabled`, `offline`, `error`, or `unknown` without ever returning target URLs, IPs, or credentials.
- Flags single points of failure (cut vertices whose loss disconnects surviving peers), asymmetric links, unverified directories, and App-only hosts that have no background daemon link.
- Exposes `mesh_discover_peers` (`{}` or `{ includeCapabilities: true }` with optional role tags and live projects), `mesh_list_repos` (`{}`), `mesh_plan_task`, `mesh_dispatch_task` (supporting project-bound dispatch, `workspaceMode: "ephemeral"` projectless Paseo `managed_directory` sessions, and explicit opt-in `provisionRepo: "bundle" | "clone" | "auto"` cross-host Git repo provisioning), `mesh_task_status` (`{ idempotencyKey }`), `mesh_failover_*`, and `mesh_transfer_file` / `mesh_transfer_status` / `mesh_transfer_cancel` for cross-host E2EE file transfers.
- Transfers files between connected hosts (`push`, `pull`, or peer-to-peer) with Tailscale/direct fast-path, lazy ephemeral `cloudflared` (`--protocol http2`) E2EE WebSocket tunnel fallback (Quick Tunnel or Named Tunnel), and automatic E2EE relay fallback, streaming SHA-256 verification, atomic rename, project-relative paths (respecting `blocks.json`), and a dedicated `inbox` directory under `~/.paseo/plugins/agentmesh-v2/inbox`. Remote hosts require Node.js 22 or later.
- Includes **Settings -> Plugins -> Agent Mesh** (and **Transfers -> Transport & Tunnel**) for opt-in `cloudflared` binary management under `~/.paseo/plugins/agentmesh-v2/bin/`, isolated Cloudflare browser authorization and tunnel provisioning under `~/.paseo/plugins/agentmesh-v2/cf-home/` (leaving `~/.cloudflared/` untouched), and one-click tunnel self-testing.
- Auto-discovers live projects from each online host (`projects.list()`) with zero manual registration. Optional per-project/host **Block** entries are stored under `~/.paseo/plugins/agentmesh-v2/blocks.json` (`default-allow-denylist`).
- **Trust boundary:** Optional **Block** toggles only guard plugin-initiated dispatches (`host-level-guardrail`). Paseo permissions remain host-level (`workspace.write`).
- Inspects ready providers, selectable models, modes, and project counts on online hosts.

## What it does not do

- Paseo plugins cannot export daemon credentials or auto-pair daemons. Link machines once via `paseo pair` and `paseo host add <url> --label <name>` (preferring Tailscale addresses over relay).
- This release removes the optional Google AgentMesh bridge, Delivery Anchor, Agent Team orchestration, and SDLC Cockpit. Existing legacy files on disk are left untouched and are no longer loaded.
- Seeing a host online grants no execution access beyond Paseo's own host permissions.

## Setup

On Paseo 0.21.3 or later, install `https://github.com/yaurora/agentmesh.git` under **Settings -> Plugins**. Open **Agent Mesh -> Machines** to verify your topology, and use **Settings** for full-mesh pairing steps.
