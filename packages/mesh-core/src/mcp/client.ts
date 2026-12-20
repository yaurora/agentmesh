import { verifyAnchorEnvelope } from "../anchor/envelope.js";
import { TaskAccess, type CredentialMode } from "../client/credentials.js";
import { request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { httpError, invalidResponse, MeshError, TASK_BLOCKED } from "../client/errors.js";
import { object } from "./inspection.js";

export async function callMcp(options: RequestOptions, peer: string, service: string, name: string, args: Record<string, unknown>, onDispatch?: () => void,
                              credentialMode?: CredentialMode) {
  if (credentialMode === undefined) return invokeMcp(options, peer, service, name, args, onDispatch);
  if (credentialMode !== "peer-bound-tar" && credentialMode !== "stock-v04") invalidResponse();
  if (credentialMode === "stock-v04") {
    if ("meshTaskId" in args || typeof args.senderPublicKey !== "string") {
      throw new MeshError("FORBIDDEN", "Stock MCP requires a signed anchor request.", 403);
    }
    // Check outbound integrity and dispatch the parsed snapshot. The receiver enforces its own pin.
    args = verifyAnchorEnvelope(args, { expectedSenderPublicKey: args.senderPublicKey, expectedTargetPeerId: peer });
  }
  const access = new TaskAccess(peer, "mcp", service, name, credentialMode);
  try {
    const scoped = await access.authorize(options, `/mesh/${peer}/mcp/${service}`);
    return await invokeMcp(scoped, peer, service, name, args, onDispatch);
  } finally {
    await access.revoke();
  }
}

async function invokeMcp(options: RequestOptions, peer: string, service: string, name: string, args: Record<string, unknown>, onDispatch?: () => void) {
  if (!/^[\w-]+$/.test(peer) || !/^[\w-][\w.-]*$/.test(service)) invalidResponse();
  const path = `/mesh/${peer}/mcp/${service}`;
  const send = options.socketPath ? httpRequest : httpsRequest;
  const signal = AbortSignal.timeout(30_000);
  const headers = { ...options.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } as Record<string, string>;
  async function exchange(method: string, params: object, id?: number) {
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      send({ ...options, path, headers, method: "POST", agent: false, signal }, resolve)
        .on("error", reject).end(JSON.stringify({ jsonrpc: "2.0", method, params, id }));
    });
    if (response.statusCode !== (id ? 200 : 202)) {
      response.destroy();
      throw httpError("/mesh/{peer}/mcp/{service}", response.statusCode!);
    }
    if (!id) { response.resume(); return; }
    const session = response.headers["mcp-session-id"];
    if (typeof session === "string" && id === 1) headers["Mcp-Session-Id"] = session;
    const sse = response.headers["content-type"]?.startsWith("text/event-stream");
    let buffer = "";
    let bytes = 0;
    response.setEncoding("utf8");
    for await (const chunk of response) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1_048_576) invalidResponse();
      buffer += chunk;
      if (sse) {
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
          if (!data.trim()) continue;
          const message = JSON.parse(data);
          if (message.id === id) return message;
        }
      }
    }
    if (sse) invalidResponse();
    return JSON.parse(buffer);
  }
  try {
    const init = await exchange("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agentmesh", version: "0.0.0" },
    }, 1);
    const version = init?.result?.protocolVersion;
    if (init?.id !== 1 || !["2025-11-25", "2025-06-18", "2025-03-26"].includes(version)) invalidResponse();
    headers["Mcp-Protocol-Version"] = version;
    await exchange("notifications/initialized", {});
    onDispatch?.();
    const response = await exchange("tools/call", { name, arguments: args }, 2);
    if (response?.jsonrpc !== "2.0" || response.id !== 2) invalidResponse();
    if (response.error) {
      if (response.error.code === -32003) throw httpError("/mcp", 403);
      invalidResponse();
    }
    if (response.result?.isError) {
      if (response.result.isError === true && response.result.structuredContent?.code === "WORK_CONFLICT")
        throw new MeshError("WORK_CONFLICT", "Review work ownership with the coordinator before replanning.");
      if ((name === "mesh_spawn_agent" || name === "mesh_restore") && response.result.isError === true && response.result.structuredContent?.code === "SPAWN_REJECTED") {
        if (response.result.structuredContent.reason === "interactive")
          throw new MeshError("SPAWN_REJECTED", TASK_BLOCKED + " on " + peer + ". No permitted unattended mode.");
        throw new MeshError("SPAWN_REJECTED", "Agent creation rejected. Check the remote provider and model.");
      }
      invalidResponse();
    }
    const result: unknown = response.result?.structuredContent ?? JSON.parse(response.result?.content?.[0]?.text);
    if (!object(result)) invalidResponse();
    return result;
  } catch (error) {
    if (error instanceof MeshError) throw error;
    if (error instanceof SyntaxError) invalidResponse();
    throw new MeshError("UNREACHABLE", "Check the local mesh node and remote MCP service.");
  } finally {
    if (headers["Mcp-Session-Id"]) {
      send({ ...options, path, headers, method: "DELETE", agent: false, signal }, res => res.resume())
        .on("error", () => {}).end();
    }
  }
}
