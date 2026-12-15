import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { HostRuntimeAdapter } from "../adapter/host-runtime.js";
import type { AgentMeshClient } from "../client/discovery.js";
import { inspect, object, tools } from "./inspection.js";
import { bridgeToken } from "./token.js";

export interface InspectionConfig {
  dataDir: string;
  port: number;
  host: HostRuntimeAdapter;
  client: AgentMeshClient;
  allowedProjectIds: readonly string[];
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
// M0 (#3) must verify forwarding. A syntactically valid hint grants no privileges.
function parseCaller(headers: IncomingMessage["headers"]) {
  const peerId = headers["x-peer-id"];
  if (peerId === undefined) return {};
  return typeof peerId === "string" && /^[A-Za-z0-9_-]+$/.test(peerId) ? { peerId } : null;
}

async function handle(req: IncomingMessage, res: ServerResponse, config: InspectionConfig) {
  if (req.headers.origin !== undefined || !parseCaller(req.headers)) return res.writeHead(403).end();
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
  if (method === "tools/list") return reply({ result: { tools } });
  if (method === "tools/call" && object(params) && tools.some(tool => tool.name === params.name)) {
    try {
      const { status, ...payload } = await inspect(config, params);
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
