Agent Mesh verifies peer-to-peer connectivity across your Paseo Connected Hosts, flags single points of failure, and inspects ready agent capabilities.

## What it does

- Reads the selected daemon's saved Connected Hosts and, on each online linked peer, verifies its own host directory (`hosts.list()`) using a single scoped Paseo client within a 5-second timeout.
- Builds the real directed N x N link matrix (`from -> to`) and classifies each link as `tailscale`, `direct`, `relay`, `missing`, `disabled`, `offline`, `error`, or `unknown` without ever returning target URLs, IPs, or credentials.
- Flags single points of failure (cut vertices whose loss disconnects surviving peers), asymmetric links, unverified directories, and App-only hosts that have no background daemon link.
- Exposes `mesh_discover_peers` (`{}` or `{ includeCapabilities: true }` with optional role tags), `mesh_list_repos` (`{}`), `mesh_dispatch_task`, and `mesh_task_status` (`{ idempotencyKey }`) for live status, outcome excerpts, orphan reconciliation, and fail-closed `safeToRedistribute` guidance.
- Provides a local repository registry and idempotent cross-host dispatcher (`mesh_dispatch_task`) under `~/.paseo/plugins/agentmesh-v2/` with credential-free Git URL validation, `read`/`execute` dispatch guardrails, remote identity/capability verification, and fail-closed `DISPATCH_OUTCOME_UNKNOWN` receipt holds.
- **Trust boundary:** Repository `read`/`execute` toggles only guard plugin-initiated dispatches. Paseo permissions remain host-level (`workspace.write`).
- Inspects ready providers, selectable models, modes, and project counts on online hosts.

## What it does not do

- Paseo plugins cannot export daemon credentials or auto-pair daemons. Link machines once via `paseo pair` and `paseo host add <url> --label <name>` (preferring Tailscale addresses over relay).
- This release removes the optional Google AgentMesh bridge, Delivery Anchor, Agent Team orchestration, and SDLC Cockpit. Existing legacy files on disk are left untouched and are no longer loaded.
- Seeing a host online grants no execution access beyond Paseo's own host permissions.

## Setup

On Paseo 0.21.3 or later, install `https://github.com/yaurora/agentmesh.git` under **Settings -> Plugins**. Open **Agent Mesh -> Machines** to verify your topology, and use **Settings** for full-mesh pairing steps.
