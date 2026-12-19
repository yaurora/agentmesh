import type { AgentMeshClient, DiscoveryFilter, MeshError } from "@agentmesh/core";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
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

// The old LaunchAgent exits before opening its socket. Its log is diagnostic
// evidence only. Never use a URL, key or path from that log to select a network.
export async function lastAddressRejection(dir: string): Promise<boolean> {
  try {
    const owner = process.geteuid!();
    const root = await lstat(dir);
    if (!root.isDirectory() || root.uid !== owner || (root.mode & 0o077)) return false;
    const log = await open(join(dir, "service.log"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await log.stat();
      if (!stat.isFile() || stat.uid !== owner || stat.nlink !== 1 || (stat.mode & 0o022)) return false;
      const tail = Buffer.alloc(Math.min(8192, stat.size));
      const { bytesRead } = await log.read(tail, 0, tail.length, stat.size - tail.length);
      const last = tail.toString("utf8", 0, bytesRead).trimEnd().split("\n").at(-1) ?? "";
      return /--control-plane .*does not match the mesh this node's stored identity was enrolled with/.test(last);
    } finally { await log.close(); }
  } catch { return false; }
}

const externalOffline = "The selected external node is offline. Agent Mesh will reconnect automatically when it returns. Use Run checks in Settings for details.";

function unavailable(cause: MeshError | null) {
  // Error.message isn't enumerable. Only expose the explicitly safe wire fields.
  if (!cause) return { code: "STARTING", message: "Mesh discovery is starting. Try again shortly." };
  const { code, message, status } = cause;
  if (code === "UNREACHABLE") return { code, message: externalOffline };
  return status === undefined ? { code, message } : { code, message, status };
}

type Pending = undefined | null | "BRIDGE_TOKEN_MISSING" | "EXTERNAL_PROFILE_UNVERIFIED" | "NODE_ADDRESS_MISMATCH" | "LEGACY_HUB_UNAVAILABLE" | "LEGACY_NODE_NOT_READY" | "BRIDGE_UNAVAILABLE" | "INSTALL_FAILED" | "PRIVATE_UNAVAILABLE";
type CurrentClient = AgentMeshClient | Pending;

function pending(client: Pending) {
  if (client === "BRIDGE_TOKEN_MISSING") return { ready: false as const, error: {
    code: client, message: "This Mac couldn’t save its local bridge token. Check the plugin folder permissions, then choose Restore bridge token in Settings to retry.",
  } };
  if (client === "EXTERNAL_PROFILE_UNVERIFIED" || client === "NODE_ADDRESS_MISMATCH") {
    const message = client === "NODE_ADDRESS_MISMATCH"
      ? "The node rejected a changed network address. Its identity is unchanged. Check the original connection in Settings."
      : "The existing node could not be verified for this Paseo installation. Its network and identity are unchanged.";
    return { ready: false as const, error: { code: client, message } };
  }
  if (client === "LEGACY_NODE_NOT_READY") return { ready: false as const, error: {
    code: client,
    message: "Your hub reported the expected router, but this node has not connected. Agent Mesh is retrying automatically. Select Run checks in Settings to retry now.",
  } };
  if (client === "LEGACY_HUB_UNAVAILABLE") return { ready: false as const, error: {
    code: client,
    message: "Agent Mesh couldn’t verify the original hub and router. Your saved identity and permissions are unchanged. Retrying automatically. Select Run checks in Settings to retry now.",
  } };
  if (client === "INSTALL_FAILED" || client === "PRIVATE_UNAVAILABLE") return { ready: false as const, error: {
    code: client, message: client === "INSTALL_FAILED"
      ? "Couldn’t download or verify Agent Mesh. Use Run checks in Settings to retry."
      : "The private network couldn’t start safely. Your saved identity was preserved. Use Run checks in Settings to retry.",
  } };
  if (client === "BRIDGE_UNAVAILABLE") return { ready: false as const, error: {
    code: client, message: "Check the task store, bridge.token permissions and bridge port, then reload the plugin.",
  } };
  const error = client === null
    ? { code: "INVALID_SETTINGS", message: "Check mesh host settings and the absolute node data directory." }
    : unavailable(null);
  return { ready: false as const, error };
}

export function discoveryStatus(client: CurrentClient) {
  if (!client || typeof client === "string") return pending(client);
  const status = client.status();
  return status.ready ? status : { ...status, error: unavailable(status.error) };
}

export function discovery(client: CurrentClient, filter: DiscoveryFilter) {
  if (!client || typeof client === "string") return { ...pending(client), peers: [] as [] };
  const snapshot = client.snapshot(filter);
  return snapshot.ready ? snapshot : { ...snapshot, error: unavailable(snapshot.error) };
}
