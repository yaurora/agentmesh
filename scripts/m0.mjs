// Disposable #3 endpoints. No Paseo client, tools with side effects, or task store.
import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, request as http } from "node:http";
import { request as https } from "node:https";
import { connect, request } from "../packages/mesh-core/dist/src/client/transport.js";
import { httpError, MeshError } from "../packages/mesh-core/dist/src/client/errors.js";
import { callMcp } from "../packages/mesh-core/dist/src/mcp/client.js";
import { bridgeToken } from "../packages/mesh-core/dist/src/mcp/token.js";

const tool = { name: "m0_echo", description: "Return a probe ID.", inputSchema: {
  type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false,
} };
const validPeer = value => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
const print = event => console.log(JSON.stringify(event));

export async function serve(dataDir, caller, log = print, port = 16780) {
  if (!validPeer(caller)) throw new Error();
  const secret = Buffer.from("Bearer " + await bridgeToken(dataDir));
  const server = createServer((req, res) => {
    handle(req, res).catch(() => res.writeHead(400).end());
  });
  async function handle(req, res) {
    const card = req.method === "GET" && req.url === "/a2a/.well-known/agent-card.json";
    const mcp = req.url === "/mcp";
    if (!card && !(req.method === "POST" && (mcp || req.url === "/a2a" || req.url === "/a2a/"))) {
      return res.writeHead(404).end();
    }
    const auth = req.headersDistinct.authorization ?? [];
    const value = Buffer.from(auth[0] ?? "");
    const bearer = auth.length === 1 && value.length === secret.length && timingSafeEqual(value, secret);
    const ids = req.headersDistinct["x-peer-id"] ?? [];
    const peer = !ids.length ? "missing" : ids.length === 1 && ids[0] === caller ? "expected" : "unexpected";
    // Record names only. Never include header values, URLs, payloads, or parser errors.
    const record = operation => log({ at: new Date().toISOString(), operation, bearer, peer,
      headers: Object.keys(req.headers).sort() });
    if (!bearer) {
      record(card ? "card" : mcp ? "mcp" : "a2a");
      return res.writeHead(401).end();
    }
    res.setHeader("Content-Type", "application/json");
    if (card) {
      record("card");
      if (peer === "unexpected") return res.writeHead(403).end();
      return res.end(JSON.stringify({
        name: "M0", description: "Read-only transport probe", version: "1.0",
        supportedInterfaces: [{ url: "http://127.0.0.1:" + req.socket.localPort + "/a2a",
          protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
        skills: [{ id: "probe", name: "Probe", description: "Read a synthetic status", tags: ["probe"] }],
      }));
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const { jsonrpc, id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (jsonrpc !== "2.0") return res.writeHead(400).end();
    const reply = result => res.end(JSON.stringify({ jsonrpc, id, result }));
    // The provider node also probes readiness locally, without a remote caller.
    if (mcp && ["initialize", "notifications/initialized", "tools/list", "ping"].includes(method)) {
      record(method);
      if (method === "notifications/initialized") return res.writeHead(202).end();
      if (method === "initialize") return reply({ protocolVersion: params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "m0", version: "1.0" } });
      return reply(method === "tools/list" ? { tools: [tool] } : {});
    }
    record(mcp ? "mcp" : "a2a");
    if (peer !== "expected") return res.writeHead(403).end();
    const probe = mcp ? params?.arguments?.id : params?.id;
    if (typeof probe !== "string" || !/^[a-f0-9-]{36}$/.test(probe)) return res.writeHead(400).end();
    if (mcp && method === "tools/call" && params.name === tool.name) {
      return reply({ content: [{ type: "text", text: JSON.stringify({ id: probe }) }] });
    }
    if (!mcp && method === "GetTask") return reply({ id: probe, contextId: probe, status: { state: "TASK_STATE_COMPLETED" } });
    res.writeHead(400).end();
  }
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function getTask(options, path, id) {
  const send = options.socketPath ? http : https;
  const response = await new Promise((resolve, reject) => {
    send({ ...options, method: "POST", path, agent: false, signal: AbortSignal.timeout(15000),
      headers: { ...options.headers, "Content-Type": "application/json", "A2A-Version": "1.0" },
    }, resolve).on("error", reject).end(JSON.stringify({ jsonrpc: "2.0", id, method: "GetTask", params: { id } }));
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw httpError("/a2a", response.statusCode);
  }
  let body = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    body += chunk;
    if (body.length > 65536) throw new Error();
  }
  const message = JSON.parse(body);
  return message?.jsonrpc === "2.0" && message.id === id && message.result?.id === id &&
    message.result.status?.state === "TASK_STATE_COMPLETED";
}

export async function check(config, provider) {
  if (!validPeer(provider)) throw new Error();
  const local = await connect(config);
  const signal = AbortSignal.timeout(30000);
  await request(local, "/readyz", signal);
  const identity = await request(local, "/mesh/identity", signal);
  if (!validPeer(identity?.peer_id) || identity.peer_id === provider) throw new Error();
  const root = "/mesh/" + provider + "/a2a/m0-a2a";
  const checks = [];
  for (const conflictingPeer of [false, true]) {
    const options = conflictingPeer ? { ...local, headers: { ...local.headers, "X-Peer-Id": provider } } : local;
    async function measure(operation, run) {
      const start = performance.now();
      const result = { operation, conflictingPeer, ok: false };
      try {
        result.ok = await run() === true;
        if (!result.ok) result.error = "INVALID_RESPONSE";
      } catch (error) {
        result.error = error instanceof MeshError ? error.code : "PROBE_FAILED";
        if (error instanceof MeshError && error.status) result.status = error.status;
      }
      checks.push({ ...result, ms: Math.round(performance.now() - start) });
      return result.ok;
    }
    const id = randomUUID();
    await measure("mcp", async () => (await callMcp(options, provider, "m0-mcp", tool.name, { id })).id === id);
    const rewritten = await measure("card", async () => {
      const card = await request(options, root + "/.well-known/agent-card.json", AbortSignal.timeout(15000));
      const iface = card?.supportedInterfaces?.[0];
      if (iface?.protocolVersion !== "1.0" || iface.protocolBinding !== "JSONRPC") return false;
      const url = new URL(iface.url);
      return url.origin === (local.socketPath ? "http://localhost" : "https://127.0.0.1:" + local.port) &&
        !url.username && !url.password && url.pathname === root && !url.search && !url.hash;
    });
    // Never follow a remote URL. Use only the known local mesh route.
    if (rewritten) await measure("a2a", () => getTask(options, root, id));
  }
  return { at: new Date().toISOString(), ok: checks.every(row => row.ok), checks };
}

if (import.meta.main) {
  const [mode, dataDir, peer, port, ...extra] = process.argv.slice(2);
  try {
    if (!dataDir || !validPeer(peer) || extra.length) throw new Error();
    if (mode === "serve" && port === undefined) {
      await serve(dataDir, peer);
      print({ listening: "127.0.0.1:16780" });
    } else if (mode === "check" && (port === undefined || (/^\d+$/.test(port) && +port > 0 && +port <= 65535))) {
      const report = await check(port ? { dataDir, transport: "tcp", port: +port } : { dataDir }, peer);
      print(report);
      if (!report.ok) process.exitCode = 1;
    } else throw new Error();
  } catch (error) {
    print({ ok: false, error: error instanceof MeshError ? error.code : "CHECK_ARGUMENTS_OR_LISTENER",
      usage: "node scripts/m0.mjs serve PROBE_DIR CALLER_ID | check NODE_DIR PROVIDER_ID [MTLS_PORT]" });
    process.exitCode = 1;
  }
}
