import type { AgentMeshClient, DiscoveryFilter, MeshError } from "@agentmesh/core";
import { homedir } from "node:os";
import { join } from "node:path";

// Match agentmesh-node's AGENTMESH_DATA_DIR override and Go os.UserConfigDir.
export function nodeDirectory(): string {
  const override = process.env.AGENTMESH_DATA_DIR?.trim();
  if (override) return override;
  const home = homedir();
  const config = process.platform === "darwin" ? join(home, "Library", "Application Support")
    : process.platform === "win32" ? process.env.APPDATA || join(home, "AppData", "Roaming")
    : process.env.XDG_CONFIG_HOME || join(home, ".config");
  return join(config, "agentmesh");
}

function unavailable(cause: MeshError | null) {
  // Error.message isn't enumerable. Only expose the explicitly safe wire fields.
  if (!cause) return { code: "STARTING", message: "Mesh discovery is starting. Try again shortly." };
  const { code, message, status } = cause;
  return status === undefined ? { code, message } : { code, message, status };
}

type Pending = undefined | null | "BRIDGE_UNAVAILABLE";
type CurrentClient = AgentMeshClient | Pending;

function pending(client: Pending) {
  if (client === "BRIDGE_UNAVAILABLE") return { ready: false as const, error: {
    code: client, message: "Check the task store, bridge.token permissions and bridge port, then reload the plugin.",
  } };
  const error = client === null
    ? { code: "INVALID_SETTINGS", message: "Check mesh host settings and the absolute node data directory." }
    : unavailable(null);
  return { ready: false as const, error };
}

export function discoveryStatus(client: CurrentClient) {
  if (!client || client === "BRIDGE_UNAVAILABLE") return pending(client);
  const status = client.status();
  return status.ready ? status : { ...status, error: unavailable(status.error) };
}

export function discovery(client: CurrentClient, filter: DiscoveryFilter) {
  if (!client || client === "BRIDGE_UNAVAILABLE") return { ...pending(client), peers: [] as [] };
  const snapshot = client.snapshot(filter);
  return snapshot.ready ? snapshot : { ...snapshot, error: unavailable(snapshot.error) };
}
