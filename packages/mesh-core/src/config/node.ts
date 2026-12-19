import { constants } from "node:fs";
import { lstat, open, readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parse, parseDocument, stringify } from "yaml";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import { bridgeToken } from "../mcp/token.js";

export interface NodeConfig {
  bridgePort: number;
  tokenPath: string;
  mcpServiceName: string;
  a2aServiceName: string;
}

export interface Diagnostic {
  check: string;
  ok: boolean;
  detail: string;
}

// Go encodes a nil slice as null. Missing required fields must still fail validation.
const stringSlice = (item: z.ZodString, max: number) =>
  z.preprocess(value => value === null ? [] : value, z.array(item).max(max));
const addresses = stringSlice(z.string().max(512), 128);
const peer = z.string().min(1).max(128);
export const nodeNetworkInfoSchema = z.object({
  listen_addresses: addresses, announced_addresses: addresses, directory_addresses: addresses,
});
export const nodeMeshInfoSchema = z.object({
  attached_routers: stringSlice(peer, 64), peer_id: peer.optional(), connected_peers: stringSlice(peer, 256).optional(),
  router_peer_id: peer.optional(), ingress_urls: stringSlice(z.string().max(2048), 64).optional(),
  local_api_socket: z.string().max(4096).optional(),
});
export type NodeNetworkInfo = z.infer<typeof nodeNetworkInfoSchema>;
export type NodeMeshInfo = z.infer<typeof nodeMeshInfoSchema>;
export interface NodeNetworkHealth {
  status: "healthy" | "degraded" | "detached" | "unsupported";
  staleAnnouncedCount: number;
  staleDirectoryCount: number;
  concreteListenCount: number;
  attachedRouterCount: number;
  hasRelayCircuit: boolean;
  summary: string;
}

function normalizeIp(address: string) {
  const ip = address.split("%", 1)[0]!.toLowerCase();
  // Use the URL parser to compare compressed and expanded IPv6 spellings.
  return isIP(ip) === 6 ? new URL("http://[" + ip + "]").hostname.slice(1, -1) : ip;
}

function directIps(addresses: string[]) {
  const ips: string[] = [];
  for (const address of addresses) {
    if (address.includes("/p2p-circuit")) continue;
    const match = /\/ip([46])\/([^/]+)(?:\/|$)/.exec(address);
    if (!match) continue;
    const ip = normalizeIp(match[2]!);
    if (isIP(ip) === Number(match[1])) ips.push(ip);
  }
  return ips;
}

function privateOrVpn(ip: string) {
  if (ip.includes(":")) return /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(ip);
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b! >= 64 && b! <= 127) || (a === 198 && (b === 18 || b === 19));
}

export function analyzeNodeNetwork(networkInfo: NodeNetworkInfo | null, meshInfo: NodeMeshInfo | null,
  hostInterfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): { health: NodeNetworkHealth; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const health: NodeNetworkHealth = {
    status: "unsupported", staleAnnouncedCount: 0, staleDirectoryCount: 0, concreteListenCount: 0,
    attachedRouterCount: 0, hasRelayCircuit: false, summary: "Node debug endpoints unavailable.",
  };
  if (!networkInfo && !meshInfo) return { health, diagnostics };
  if (networkInfo) {
    const { listen_addresses, announced_addresses, directory_addresses } = networkInfo;
    health.hasRelayCircuit = [listen_addresses, announced_addresses, directory_addresses]
      .some(entries => entries.some(address => address.includes("/p2p-circuit")));
    health.concreteListenCount = directIps(listen_addresses).filter(ip => ip !== "0.0.0.0" && ip !== "::").length;
    diagnostics.push({ check: "Node P2P listeners", ok: !health.concreteListenCount, detail: health.concreteListenCount
      ? health.concreteListenCount + " concrete bindings. Use wildcard --listen bindings to survive address changes."
      : "No concrete IP bindings detected." });

    const local = new Set<string>();
    for (const entries of Object.values(hostInterfaces)) {
      for (const entry of entries ?? []) if (!entry.internal) local.add(normalizeIp(entry.address));
    }
    const nonLoopback = (ip: string) => !ip.startsWith("127.") && ip !== "::1";
    const announced = new Set(directIps(announced_addresses).filter(nonLoopback));
    const directory = new Set(directIps(directory_addresses).filter(nonLoopback));
    const missing = (source: Set<string>, target: Set<string>) => [...source].filter(ip => !target.has(ip)).length;
    health.staleAnnouncedCount = missing(announced, local);
    health.staleDirectoryCount = missing(directory, local);
    const lag = missing(announced, directory);
    const ok = !health.staleAnnouncedCount && !health.staleDirectoryCount && !lag;
    let detail = ok ? "Announced and directory addresses match current interfaces."
      : health.staleAnnouncedCount + " stale announced, " + health.staleDirectoryCount + " stale directory, " +
        lag + " missing from directory. Allow time for the node to republish after a network change.";
    if (health.hasRelayCircuit && [...announced].some(privateOrVpn)) {
      detail += " Private or VPN addresses advertised alongside relay circuits. Consider --announce-private=false on roaming or VPN nodes.";
    }
    diagnostics.push({ check: "Node address drift", ok, detail });
  }
  if (meshInfo) {
    health.attachedRouterCount = meshInfo.attached_routers.length;
    diagnostics.push({ check: "Mesh router attachment", ok: health.attachedRouterCount > 0,
      detail: health.attachedRouterCount ? health.attachedRouterCount + " attached routers."
        : "No attached routers. Check node connectivity and --monitor-interval 15s." });
  }
  if (meshInfo && !health.attachedRouterCount) {
    health.status = "detached";
    health.summary = "Mesh node unreachable or detached from router.";
  } else if (diagnostics.some(check => !check.ok)) {
    health.status = "degraded";
    health.summary = "Node listener bindings or published addresses need attention.";
  } else {
    health.status = "healthy";
    health.summary = "Available node network checks passed.";
  }
  return { health, diagnostics };
}

function services(config: NodeConfig) {
  if (config.mcpServiceName === config.a2aServiceName || !Number.isInteger(config.bridgePort) ||
      config.bridgePort < 1 || config.bridgePort > 65535 || !isAbsolute(config.tokenPath)) {
    throw new Error("Use distinct service names, a valid bridge port and an absolute token path.");
  }
  return (["mcp", "a2a"] as const).map(type => {
    const name = config[`${type}ServiceName`];
    if (name.split(".").some(label => !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,62}$/.test(label))) {
      throw new Error("Invalid service name.");
    }
    return { type, name, target_url: `http://127.0.0.1:${config.bridgePort}/${type}`, target_auth_path: config.tokenPath };
  });
}

export function generateNodeConfig(config: NodeConfig) {
  return stringify({ version: "v1alpha1", services: services(config) });
}

async function externalFile(path: string, maxBytes?: number) {
  const before = await lstat(path);
  if (!before.isFile()) throw new Error();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await file.stat();
    if (!s.isFile() || s.dev !== before.dev || s.ino !== before.ino || s.nlink !== 1 ||
        s.uid !== process.geteuid!() || (s.mode & 0o7777) !== 0o600) throw new Error();
    if (maxBytes === undefined) return; // Never read the external identity database.
    if (s.size > maxBytes) throw new Error();
    const buffer = Buffer.alloc(s.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== s.size) throw new Error();
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally { await file.close(); }
}

export const legacyConfig = z.strictObject({
  version: z.literal("v1alpha1"),
  labels: z.record(z.string(), z.string()),
  services: z.tuple([z.strictObject({
    type: z.literal("mcp"), name: z.string(), target_url: z.string(), target_auth_path: z.string(),
  })]),
  attenuation: z.strictObject({
    policies: z.array(z.string()).min(1), checks: z.array(z.string()).optional(), rules: z.array(z.string()).optional(),
    require_task_scope: z.boolean().optional(), max_task_ttl: z.string().optional(),
  }),
});

function unverifiedBinding() {
  return new MeshError("FORBIDDEN", "External node ownership or static MCP binding could not be verified.", 403);
}

/** Read-only inspection. Only the restricted follower can report a recoverable missing file. */
export async function externalNodeBindingStatus(dataDir: string, config: NodeConfig): Promise<"verified" | "missing-token"> {
  try {
    if (process.platform === "win32" || !isAbsolute(dataDir)) throw new Error();
    const [mcp, a2a] = services(config);
    const dir = await lstat(dataDir);
    const tokenDir = await lstat(dirname(config.tokenPath));
    if (!dir.isDirectory() || dir.uid !== process.geteuid!() || (dir.mode & 0o7777) !== 0o700 ||
        !tokenDir.isDirectory() || tokenDir.uid !== dir.uid || (tokenDir.mode & 0o022)) throw new Error();
    await externalFile(join(dataDir, "agent.db"));
    const yaml = await externalFile(join(dataDir, "agentmesh-node.yaml"), 1_048_576);
    if (!yaml || !mcp || !a2a) throw new Error();
    const document = parseDocument(yaml, { logLevel: "silent" });
    if (document.errors.length || document.warnings.length) throw new Error();
    const doc = document.toJS({ maxAliasCount: 0 });
    if (doc?.version !== "v1alpha1" || !Array.isArray(doc.services)) throw new Error();
    const names = new Set<string>();
    for (const row of doc.services) {
      if (!row || typeof row.name !== "string" || typeof row.type !== "string" || names.has(row.name)) throw new Error();
      names.add(row.name);
      // A generated A2A companion may share the token, never an arbitrary target.
      const expected = row.name === mcp.name ? mcp : row.target_auth_path === config.tokenPath ? a2a : undefined;
      if (expected) {
        if (row.type !== expected.type || row.name !== expected.name || row.target_url !== expected.target_url ||
            row.target_auth_path !== config.tokenPath || "command" in row || "env" in row || "ingress" in row) throw new Error();
      } else if (row.target_url === mcp.target_url) throw new Error();
    }
    if (!names.has(mcp.name)) throw new Error();
    let token;
    try { token = await externalFile(config.tokenPath, 64); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" &&
          config.tokenPath === join(dirname(config.tokenPath), "bridge.token") &&
          legacyConfig.safeParse(doc).success) return "missing-token";
      throw error;
    }
    if (!token || !/^[0-9a-f]{64}$/.test(token)) throw new Error();
    return "verified";
  } catch {
    throw unverifiedBinding();
  }
}

export async function requireExternalNodeBinding(dataDir: string, config: NodeConfig): Promise<void> {
  if (await externalNodeBindingStatus(dataDir, config) !== "verified") throw unverifiedBinding();
}

/** The host must confirm the follower is stopped before authorizing this local repair. */
export async function restoreLegacyBridgeToken(dataDir: string, config: NodeConfig, signal: AbortSignal) {
  if (await externalNodeBindingStatus(dataDir, config) !== "missing-token") throw unverifiedBinding();
  signal.throwIfAborted();
  await bridgeToken(dirname(config.tokenPath));
  await requireExternalNodeBinding(dataDir, config);
}

// Never echo hostnames, addresses or local paths from the YAML.
function observed(value: unknown) {
  if (value === undefined) return "missing";
  const target = typeof value === "string" && /^http:\/\/127\.0\.0\.1:(\d+\/(?:mcp|a2a))$/.exec(value);
  return target ? "loopback port " + target[1] : "unrecognized value";
}

export async function diagnoseNode(client: AgentMeshClient, config: NodeConfig, path: string): Promise<Diagnostic[]> {
  const checks: Diagnostic[] = [];
  await client.refresh().catch(() => {});
  const state = client.status();
  checks.push({ check: "Node connection", ok: state.ready, detail: state.ready
    ? "Transport, /healthz, /readyz, /mesh/identity and peer evidence verified."
    : [state.error?.code, state.error?.status, state.error?.message.replaceAll("127.0.0.1", "loopback")].filter(Boolean).join(" ") });
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > 1_048_576) throw new Error();
    const doc = parse(await readFile(path, "utf8"), { maxAliasCount: 0, logLevel: "silent" });
    if (!Array.isArray(doc?.services) || (doc.version !== undefined && doc.version !== "v1alpha1")) throw new Error();
    for (const expected of services(config)) {
      const rows = doc.services.filter((s: unknown) => typeof s === "object" && s && "name" in s && s.name === expected.name);
      if (expected.type === "a2a" && rows.length === 0) {
        checks.push({ check: `a2a://${expected.name}`, ok: false, detail: "A2A is unavailable on this node. MCP is checked separately." });
        continue;
      }
      const row = rows.at(-1);
      const diff = [];
      if (row?.type !== expected.type || rows.some((s: { type: unknown }) => s.type !== expected.type)) {
        diff.push("Declare this service only as " + expected.type + ".");
      }
      if (row?.target_url !== expected.target_url) {
        diff.push(`target_url: ${observed(row?.target_url)} → ${observed(expected.target_url)}`);
      }
      if (row?.target_auth_path !== expected.target_auth_path) diff.push("target_auth_path must match the bridge token path.");
      checks.push({ check: `${expected.type}://${expected.name}`, ok: !diff.length,
        detail: diff.length ? diff.join("\n") + "\nUpdate the static service and restart the node." : "Static target and token path match." });
    }
  } catch {
    checks.push({ check: "agentmesh-node.yaml", ok: false, detail: "Check the node --config file path, permissions and v1alpha1 services list." });
  }
  if (state.ready) {
    try {
      const network = await client.networkHealth();
      if (network.status !== "unsupported") checks.push(...network.diagnostics);
    } catch {
      checks.push({ check: "Node network inspection", ok: false, detail: "Check access to the node debug endpoints." });
    }
  }
  return checks;
}
