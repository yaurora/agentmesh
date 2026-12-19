import { gitArtifact, safeText } from "./artifacts.js";
import { createHash } from "node:crypto";
import { MeshError } from "../client/errors.js";
import { object } from "../mcp/inspection.js";
import type { MeshTaskRecord } from "../tasks/store.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { InspectionConfig } from "../mcp/bridge.js";
import { admitsCaller, callerProjects, executionProjects } from "../mcp/access.js";

export async function handleA2A(req: IncomingMessage, res: ServerResponse, config: InspectionConfig, peerId?: string) {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && req.url === "/a2a/.well-known/agent-card.json") {
    // The node rewrites interfaces relative to target_url. Never echo Host or project paths.
    return res.end(JSON.stringify({
      name: "Agent Mesh Bridge", description: "Delegate coding tasks to allowed projects.",
      version: "1.0", supportedInterfaces: [{
        url: `http://127.0.0.1:${req.socket.localPort}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0",
      }],
      capabilities: { streaming: true, pushNotifications: false },
      defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain", "application/json"],
      skills: executionProjects(config, peerId).map(id => ({
        id: "code-task:" + id, name: "Code task for " + id, tags: ["code"],
        description: "Send a prompt with metadata.projectId set to " + id + ".",
      })),
    }));
  }
  if (req.url !== "/a2a" && req.url !== "/a2a/") return res.writeHead(404).end();
  if (req.method !== "POST") return res.writeHead(405).end();
  if (!peerId || !admitsCaller(config, peerId)) return res.writeHead(403).end();
  const { tasks, client } = config;
  const allowedProjectIds = callerProjects(config, peerId);
  const local = client.status();
  if (!tasks || !local.ready) return res.writeHead(503).end();
  if (!req.headers["content-type"]?.startsWith("application/json")) return res.writeHead(415).end();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65_536) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { return res.writeHead(400).end(); }
  if (!object(body) || body.jsonrpc !== "2.0" || (!Number.isSafeInteger(body.id) && typeof body.id !== "string") ||
      !object(body.params)) return res.writeHead(400).end();
  const { id, method, params } = body;
  const reply = (result: object) => res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const error = (code: number, message: string, status = 200) =>
    res.writeHead(status).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  if (req.headers["a2a-version"] && req.headers["a2a-version"] !== "1.0") return error(-32009, "Use A2A version 1.0.");
  const refused = () => error(-32001, "Check caller identity and project access.", 403);
  const owned = (taskId: unknown) => {
    const row = typeof taskId === "string" ? tasks.store.get(taskId) : undefined;
    return row && row.protocol === "a2a" && row.direction === "inbound" && row.callerPeerId === peerId &&
      row.calleePeerId === local.localPeerId && allowedProjectIds.includes(row.projectId) ? row : undefined;
  };
  try {
    if (method === "GetTask" || method === "CancelTask" || method === "SubscribeToTask") {
      const row = owned(params.id);
      if (!row) return refused();
      if (method === "SubscribeToTask") {
        if (terminal(row)) return error(-32004, "Task has already finished.");
        return observe(res, config, id, row, true, false);
      }
      if (method === "CancelTask") {
        if (terminal(row)) return error(-32002, "Task has already finished.");
        await tasks.receive(peerId, "mesh_cancel_agent", { meshTaskId: row.meshTaskId }, "a2a");
      }
      return reply(await task(owned(params.id)!, config));
    }
    if (method !== "SendMessage" && method !== "SendStreamingMessage") return error(-32601, "Unsupported A2A method.");
    const { message } = params;
    if (!object(message) || typeof message.messageId !== "string" || !message.messageId ||
        message.role !== "ROLE_USER" || !Array.isArray(message.parts) ||
        !message.parts.every(part => object(part) && typeof part.text === "string")) return error(-32602, "Use a user text message.");
    const prompt = message.parts.map(part => part.text).join("\n");
    if (!prompt.trim()) return error(-32602, "Use a non-empty prompt.");
    const meta = message.metadata ?? params.metadata ?? {};
    if (!object(meta) || "cwd" in meta || "path" in meta || "projectPath" in meta) return refused();
    const meshTaskId = message.taskId ?? createHash("sha256").update(JSON.stringify([peerId, message.messageId])).digest("hex");
    const fresh = typeof meshTaskId === "string" && !tasks.store.get(meshTaskId);
    if (message.taskId !== undefined) {
      const row = owned(message.taskId);
      if (!row || (meta.projectId && meta.projectId !== row.projectId)) return refused();
      if (terminal(row)) return error(-32004, "Task has already finished.");
      if (row.pendingPermission) {
        if (meta.permissionId !== row.pendingPermission.permissionId || !["allow", "deny"].includes(String(meta.decision))) return refused();
        await tasks.receive(peerId, "mesh_respond_permission", { meshTaskId, permissionId: meta.permissionId, decision: meta.decision, reason: meta.reason }, "a2a");
      } else {
        if (meta.permissionId || meta.decision) return refused();
        await tasks.receive(peerId, "mesh_send_prompt", { meshTaskId, prompt, behavior: "queue" }, "a2a");
      }
    } else {
      const { projectId } = meta;
      if (typeof projectId !== "string" || !allowedProjectIds.includes(projectId)) return refused();
      await tasks.receive(peerId, "mesh_spawn_agent", {
        meshTaskId, projectId, title: "A2A coding task", prompt, createWorktree: { action: "branch-off" },
      }, "a2a");
    }
    const row = owned(meshTaskId);
    if (!row) return refused();
    const streaming = method === "SendStreamingMessage";
    if (streaming || !object(params.configuration) || params.configuration.returnImmediately !== true) {
      return observe(res, config, id, row, streaming, fresh);
    }
    return reply({ task: await task(row, config) });
  } catch (cause) {
    if (cause instanceof MeshError && cause.code === "FORBIDDEN") return refused();
    if (cause instanceof MeshError && cause.code === "CONFLICT") return error(-32009, "Dispatch key conflict.", 409);
    return error(-32603, "Check local task and host availability.", 503);
  }
}

function terminal(row: MeshTaskRecord) {
  return ["completed", "failed", "canceled"].includes(row.state);
}

async function task(row: MeshTaskRecord, config: InspectionConfig) {
  const id = row.meshTaskId;
  const text = row.lastSummary && safeText(row.lastSummary);
  const status = {
    state: "TASK_STATE_" + row.state.toUpperCase(), timestamp: row.updatedAt,
    ...(text || row.pendingPermission ? { message: {
      messageId: id + "-" + row.lastSeq, role: "ROLE_AGENT", parts: [{ text: text || "Permission required." }],
      metadata: { permission: row.pendingPermission },
    } } : {}),
  };
  const artifacts: object[] = [];
  if (row.state === "completed") {
    if (text) artifacts.push({ artifactId: id + "-summary", name: "Summary", parts: [{ text }] });
    const git = await gitArtifact(config.host, row).catch(() => undefined);
    if (git || row.git) artifacts.push({ artifactId: id + "-git", name: "Git", parts: [{ data: git ?? row.git }] });
  }
  return { id, contextId: id, status, artifacts };
}

// Serialize status and artifact production. A workspace diff must arrive before the terminal event.
function observe(res: ServerResponse, config: InspectionConfig, id: unknown, initial: MeshTaskRecord, streaming: boolean, fresh: boolean) {
  if (res.destroyed) return;
  if (streaming) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  function emit(result: object) {
    const data = JSON.stringify({ jsonrpc: "2.0", id, result });
    if (streaming) res.write("data: " + data + "\n\n");
    else res.end(data);
  }
  let pending = Promise.resolve();
  let started = false;
  function enqueue(row: MeshTaskRecord) {
    if (row.meshTaskId !== initial.meshTaskId) return;
    pending = pending.then(async () => {
      if (res.destroyed || res.writableEnded) return;
      if (!streaming && !terminal(row) && row.state !== "input_required") return;
      const current = await task(row, config);
      if (!started) {
        emit({ task: current });
        started = true;
      } else {
        const ids = { taskId: current.id, contextId: current.contextId };
        for (const artifact of current.artifacts) emit({ artifactUpdate: { ...ids, artifact, lastChunk: true } });
        emit({ statusUpdate: { ...ids, status: current.status } });
      }
      if (terminal(row)) res.end();
    }).catch(() => { res.destroy(); });
  }
  const unsubscribe = config.tasks!.store.subscribe(enqueue);
  res.once("close", unsubscribe);
  if (fresh && streaming && initial.state === "working") enqueue({ ...initial, state: "submitted", updatedAt: initial.createdAt });
  enqueue(initial);
}
