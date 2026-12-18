import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { bridgeToken } from "../mcp/token.js";
import { anchorPeerIdSchema, MAX_ANCHOR_ENVELOPE_BYTES } from "./envelope.js";
import { anchorTools, DeliveryAnchor, type DeliveryAnchorConfig } from "./service.js";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const limit = MAX_ANCHOR_ENVELOPE_BYTES + 8192;
const rpc = z.object({
  jsonrpc: z.literal("2.0"), method: z.string(), id: z.union([z.int(), z.string().max(256)]).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

async function handle(req: IncomingMessage, res: ServerResponse, anchor: DeliveryAnchor, bearer: Buffer) {
  const reject = (status: number) => res.writeHead(status).end();
  if (req.headers.origin !== undefined) return reject(403);
  const auth = Buffer.from(req.headers.authorization ?? "");
  if (req.headersDistinct.authorization?.length !== 1 || auth.length !== bearer.length || !timingSafeEqual(auth, bearer)) {
    return reject(401);
  }
  const peerHeaders = req.headersDistinct["x-peer-id"];
  let peerId: string | null = null;
  if (peerHeaders !== undefined) {
    const peer = anchorPeerIdSchema.safeParse(peerHeaders[0]);
    if (peerHeaders.length !== 1 || !peer.success) return reject(403);
    peerId = peer.data;
  }
  if (req.url !== "/mcp") return reject(404);
  if (req.method !== "POST") return reject(405);
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") return reject(415);
  if (Number(req.headers["content-length"]) > limit) return reject(413);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) { req.resume(); return reject(413); }
    chunks.push(chunk);
  }
  const { id, method, params } = rpc.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  // Stock v0.4.0 probes local MCP readiness with the bridge bearer alone.
  if (id === undefined) {
    if (method === "notifications/initialized") return reject(202);
    return reject(peerId ? 400 : 403);
  }
  const reply = (result: object) => res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") {
    const version = params?.protocolVersion;
    return reply({ protocolVersion: typeof version === "string" && versions.includes(version) ? version : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: "agentmesh-anchor", version: "0.0.0" } });
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: anchorTools.map(name => ({ name, inputSchema: { type: "object" } })) });
  if (!peerId) return reject(403);
  if (method !== "tools/call" || typeof params?.name !== "string") return reject(400);
  const signed = await anchor.handleRequest(peerId, params.arguments, params.name);
  // Avoid duplicating base64 chunks in the 1 MiB MCP response.
  return reply({ structuredContent: signed, content: [] });
}

export async function startAnchorServer(config: DeliveryAnchorConfig & { port: number; watchdogIntervalMs?: number }) {
  const port = z.int().min(0).max(65535).parse(config.port);
  const anchor = await DeliveryAnchor.open(config);
  try {
    const bearer = Buffer.from("Bearer " + await bridgeToken(config.dataDir));
    const server = createServer((req, res) => {
      void handle(req, res, anchor, bearer).catch(error => {
        const status = error instanceof MeshError ? error.status ?? 403 :
          error instanceof SyntaxError || error instanceof z.ZodError ? 400 : 503;
        res.writeHead(status).end();
      });
    });
    anchor.startWatchdog(config.watchdogIntervalMs);
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new MeshError("UNREADY", "Loopback binding failed.", 503);
    return { address, publicKey: anchor.publicKey, manageClassA: anchor.manageClassA.bind(anchor), async close() {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await anchor.stop();
    } };
  } catch (error) {
    await anchor.stop();
    throw error;
  }
}
