import type { PeerLinks } from "./links.js";
import type { MeshMachines } from "./machines.js";
import type { TeamStateReplica } from "../tasks/team-state.js";
import type { ArtifactStore } from "../tasks/transfer.js";
import { admitsCaller, type PeerAccess } from "./access.js";
import { audit } from "../tasks/audit.js";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { HostRuntimeAdapter } from "../adapter/host-runtime.js";
import type { AgentMeshClient } from "../client/discovery.js";
import { inspect, object, tools } from "./inspection.js";
import { taskTools, type TaskCoordinator } from "../tasks/coordinator.js";
import { MeshError, NO_UNATTENDED_MODE } from "../client/errors.js";
import { handleA2A } from "../a2a/server.js";
import { bridgeToken } from "./token.js";

export interface PairingPolicy {
  mode: "off" | "manual-approval" | "tailscale-trusted-roles";
  approvedPeerIds: string[];
  trustedRoles: string[];
  tailscaleUrl: string | null;
}

export interface InspectionConfig {
  links?: PeerLinks;
  machines?: MeshMachines;
  teamState?: TeamStateReplica;
  artifacts?: ArtifactStore;
  pairing?: PairingPolicy;
  dataDir: string;
  port: number;
  host: HostRuntimeAdapter;
  tasks?: TaskCoordinator;
  client: AgentMeshClient;
  allowedProjectIds: readonly string[];
  /** When set, remote callers need an accepted relationship and see only the projects shared with them. */
  access?: PeerAccess | undefined;
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
// M0 (#3) must verify forwarding. A syntactically valid hint grants no privileges.
function parseCaller(headers: IncomingMessage["headers"]) {
  const peerId = headers["x-peer-id"];
  if (peerId === undefined) return {};
  return typeof peerId === "string" && /^[A-Za-z0-9_-]+$/.test(peerId) ? { peerId } : null;
}

async function handle(req: IncomingMessage, res: ServerResponse, config: InspectionConfig) {
  const caller = parseCaller(req.headers);
  if (req.headers.origin !== undefined || !caller) return res.writeHead(403).end();
  if (req.url?.startsWith("/a2a")) return handleA2A(req, res, config, caller.peerId);
  if (req.url !== "/mcp") return res.writeHead(404).end();
  if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") return res.writeHead(415).end();
  const protocol = req.headers["mcp-protocol-version"];
  if (protocol !== undefined && (typeof protocol !== "string" || !versions.includes(protocol))) return res.writeHead(400).end();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  let message: unknown;
  try {
    message = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return res.writeHead(400).end();
  }
  if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return res.writeHead(400).end();
  const { id, method, params } = message;
  if (id === undefined && method.startsWith("notifications/")) return res.writeHead(202).end();
  if (typeof id !== "string" && !Number.isSafeInteger(id)) return res.writeHead(400).end();
  function reply(payload: object, status = 200) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
  }
  if (method === "initialize" && object(params)) {
    const version = params.protocolVersion;
    return reply({ result: {
      protocolVersion: typeof version === "string" && versions.includes(version) ? version : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: "agentmesh", version: "0.0.0" },
    } });
  }
  if (method === "ping") return reply({ result: {} });
  if (method === "tools/list") {
    const extra = config.tasks ? taskTools.map(name => ({ name, inputSchema: { type: "object" } })) : [];
    if (config.links) extra.push({ name: "mesh_peer_trust", inputSchema: { type: "object" } });
    if (config.machines) extra.push({ name: "mesh_machine_intro", inputSchema: { type: "object" } });
    if (config.teamState) extra.push({ name: "mesh_team_state_sync", inputSchema: { type: "object" } });
    if (config.artifacts) extra.push({ name: "mesh_fetch_artifact", inputSchema: { type: "object" } });
    const pairing = config.pairing && config.host.createNativePairingOffer ? [{ name: "mesh_request_host_pairing",
      inputSchema: { type: "object", properties: {}, additionalProperties: false } }] : [];
    return reply({ result: { tools: [...tools, ...extra, ...pairing] } });
  }
  if (method === "tools/call" && object(params) && params.name === "mesh_machine_intro") {
    if (config.machines && caller.peerId) {
      try {
        const data = await config.machines.receive(caller.peerId, params.arguments);
        return reply({ result: { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] } });
      } catch { /* Do not disclose membership data to an unverified caller. */ }
    }
    return reply({ error: { code: -32003, message: "Cannot verify mesh machine introduction." } }, 403);
  }
  if (method === "tools/call" && object(params) && params.name === "mesh_peer_trust") {
    if (config.links && caller.peerId && !config.machines?.blocksPairing(caller.peerId)) {
      try {
        const data = await config.links.receive(caller.peerId, params.arguments);
        return reply({ result: { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] } });
      } catch { /* Do not disclose relationship data to an unverified caller. */ }
    }
    return reply({ error: { code: -32003, message: "Cannot verify peer relationship." } }, 403);
  }
  if (method === "tools/call" && object(params) && params.name === "mesh_request_host_pairing") {
    const deny = () => reply({ error: { code: -32003, message: "Pairing is not authorized." } }, 403);
    const policy = config.pairing;
    if (!caller.peerId || !config.host.createNativePairingOffer || !policy || policy.mode === "off" || !config.client.status().ready ||
        (params.arguments !== undefined && (!object(params.arguments) || Object.keys(params.arguments).length))) return deny();
    try {
      const roles = await config.client.verifiedRoles(caller.peerId);
      const direct = policy.mode === "tailscale-trusted-roles" && policy.tailscaleUrl &&
        roles.some(role => policy.trustedRoles.includes(role));
      const approved = policy.mode === "manual-approval" && policy.approvedPeerIds.includes(caller.peerId);
      if ((!direct && !approved) || config.machines?.blocksPairing(caller.peerId)) return deny();
      const offer = await config.host.createNativePairingOffer({ peerId: caller.peerId, roles });
      if (config.machines?.blocksPairing(caller.peerId)) return deny();
      if (direct && (offer.transport !== "tailscale" || offer.connection !== policy.tailscaleUrl)) return deny();
      audit({ callerPeerId: caller.peerId }, "pairing.granted");
      return reply({ result: { content: [{ type: "text", text: "Native pairing authorized." }], structuredContent: offer } });
    } catch { return deny(); }
  }
  if (method === "tools/call" && object(params) && params.name === "mesh_team_state_sync") {
    if (!caller.peerId || !admitsCaller(config, caller.peerId) || !config.teamState) {
      return reply({ error: { code: -32003, message: "Team-state synchronization requires an admitted mesh machine." } }, 403);
    }
    try {
      const data = await config.teamState.receiveSync(caller.peerId, params.arguments);
      return reply({ result: { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] } });
    } catch (error) {
      if (error instanceof MeshError && error.code === "FORBIDDEN") {
        return reply({ error: { code: -32003, message: error.message } }, 403);
      }
      return reply({ error: { code: -32000, message: "Team-state sync failed." } }, 503);
    }
  }
  if (method === "tools/call" && object(params) && params.name === "mesh_fetch_artifact") {
    if (!caller.peerId || !admitsCaller(config, caller.peerId) || !config.artifacts) {
      return reply({ error: { code: -32003, message: "Artifact access requires an admitted mesh machine." } }, 403);
    }
    try {
      const args = object(params.arguments) ? params.arguments : {};
      const data = await config.artifacts.readChunk({
        callerPeerId: caller.peerId,
        runId: String(args.runId ?? ""),
        digest: String(args.digest ?? ""),
        offset: Number(args.offset ?? 0),
        ...(args.maxBytes !== undefined ? { maxBytes: Number(args.maxBytes) } : {}),
      });
      if (!admitsCaller(config, caller.peerId)) return reply({ error: { code: -32003, message: "Access revoked." } }, 403);
      return reply({ result: { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] } });
    } catch (error) {
      if (error instanceof MeshError && error.code === "FORBIDDEN") {
        return reply({ error: { code: -32003, message: error.message } }, 403);
      }
      if (error instanceof Error && error.name === "ZodError") {
        return reply({ error: { code: -32602, message: "Invalid artifact chunk request." } }, 400);
      }
      return reply({ error: { code: -32000, message: "Artifact read failed." } }, 503);
    }
  }
  const known = method === "tools/call" && object(params) && typeof params.name === "string" &&
    ((config.tasks && taskTools.includes(params.name)) || tools.some(tool => tool.name === params.name));
  if (known && !admitsCaller(config, caller.peerId)) return reply({ error: { code: -32003, message: "Connect to this machine first." } }, 403);
  if (method === "tools/call" && object(params) && typeof params.name === "string" && config.tasks && taskTools.includes(params.name)) {
    if (!caller.peerId) return reply({ error: { code: -32003, message: "Missing authenticated caller." } }, 403);
    try {
      const data = await config.tasks.receive(caller.peerId, params.name, params.arguments);
      return reply({ result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } });
    } catch (error) {
      if (error instanceof MeshError && error.code === "FORBIDDEN") {
        return reply({ error: { code: -32003, message: error.message } }, 403);
      }
      if (error instanceof MeshError && error.code === "CONFLICT")
        return reply({ error: { code: -32009, message: "Dispatch key conflict." } }, 409);
      if (error instanceof MeshError && (error.code === "SPAWN_REJECTED" || error.code === "WORK_CONFLICT")) {
        let refusal = "Agent creation rejected. Check the host provider and model.";
        if (error.code === "WORK_CONFLICT") refusal = "Review work ownership with the coordinator.";
        else if (error.message === NO_UNATTENDED_MODE) refusal = NO_UNATTENDED_MODE;
        return reply({ result: { isError: true, structuredContent: { code: error.code,
          ...(error.message === NO_UNATTENDED_MODE && { reason: "interactive" }) },
          content: [{ type: "text", text: refusal }] } });
      }
      return reply({ error: { code: -32000, message: "Task operation failed. Check peer and host readiness." } }, 503);
    }
  }
  if (method === "tools/call" && object(params) && tools.some(tool => tool.name === params.name)) {
    try {
      const { status, ...payload } = await inspect(config, params, caller.peerId);
      return reply(payload, status);
    } catch {
      return reply({ error: { code: -32000, message: "Cannot inspect host. Check local daemon access and settings." } }, 503);
    }
  }
  return reply({ error: { code: -32601, message: "Unsupported MCP method." } });
}

export async function startInspectionBridge(config: InspectionConfig) {
  if (config.allowedProjectIds.some(id => !/^[A-Za-z0-9_-]+$/.test(id))) throw new Error("Invalid project ID in allowlist.");
  const expected = Buffer.from("Bearer " + await bridgeToken(config.dataDir));
  const server = createServer((req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    void handle(req, res, config).catch(() => res.writeHead(500).end());
  });
  server.listen(config.port, "127.0.0.1");
  await once(server, "listening");
  return {
    address: server.address() as AddressInfo,
    async close() {
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
