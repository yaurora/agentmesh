import { TaskAccess } from "../client/credentials.js";
import { randomUUID } from "node:crypto";
import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { httpError, MeshError } from "../client/errors.js";
import { connect, request as probe, type MeshConnection } from "../client/transport.js";
import { object } from "../mcp/inspection.js";

export interface A2ARequest {
  peerId: string;
  serviceName: string;
  prompt?: string;
  projectId?: string;
  taskId?: string;
  permissionId?: string;
  decision?: "allow" | "deny";
  reason?: string;
}

export interface A2AUpdate {
  remoteTaskId: string;
  state: "submitted" | "working" | "input_required" | "completed" | "failed" | "canceled";
  lastSummary?: string;
  pendingPermission?: unknown;
}

function invalid(): never {
  throw new MeshError("INVALID_RESPONSE", "Check the remote A2A 1.0 card and task response.");
}

async function requestNode(access: TaskAccess, config: MeshConnection, path: string, signal: AbortSignal, body?: object, stream = false) {
  const connection = await connect(config);
  await probe(connection, "/readyz", AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  const options = await access.authorize(connection, path);
  const request = options.socketPath ? http : https;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request({
      ...options, path, signal: AbortSignal.any([signal, AbortSignal.timeout(stream ? 300_000 : 15_000)]), agent: false,
      method: body ? "POST" : "GET",
      headers: { ...options.headers, "content-type": "application/json", "a2a-version": "1.0", accept: stream ? "text/event-stream" : "application/json" },
    }, resolve).on("error", reject).end(body && JSON.stringify(body));
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw httpError("A2A service", response.statusCode!);
  }
  return response;
}

async function json(response: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 1_048_576) invalid();
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
  return object(value) ? value : invalid();
}

async function* frames(response: IncomingMessage) {
  if (!response.headers["content-type"]?.startsWith("text/event-stream")) {
    response.destroy();
    invalid();
  }
  let buffer = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    buffer += chunk;
    if (buffer.length > 1_048_576) invalid();
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(buffer);
      if (!boundary) break;
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
      if (data.trim()) yield JSON.parse(data) as unknown;
    }
  }
}

function parts(message: unknown) {
  if (!object(message) || !Array.isArray(message.parts)) return "";
  return message.parts.flatMap(part => object(part) && typeof part.text === "string" ? [part.text] : []).join("\n");
}

function update(task: unknown): A2AUpdate {
  if (!object(task) || typeof task.id !== "string" || !task.id || !object(task.status)) invalid();
  const state = task.status.state;
  const states = {
    TASK_STATE_SUBMITTED: "submitted", TASK_STATE_WORKING: "working", TASK_STATE_INPUT_REQUIRED: "input_required",
    TASK_STATE_FAILED: "failed", TASK_STATE_REJECTED: "failed", TASK_STATE_COMPLETED: "completed", TASK_STATE_CANCELED: "canceled",
  } as const;
  if (typeof state !== "string" || !Object.hasOwn(states, state)) invalid();
  const metadata = object(task.status.message) ? task.status.message.metadata : undefined;
  const text = parts(task.status.message) || (Array.isArray(task.artifacts) ? task.artifacts.map(parts).join("\n") : "");
  return {
    remoteTaskId: task.id, state: states[state as keyof typeof states],
    ...(state === "TASK_STATE_INPUT_REQUIRED" && object(metadata) ? { pendingPermission: metadata.permission } : {}),
    ...(text ? { lastSummary: text.slice(0, 8192) } : {}),
  };
}

function message(args: A2ARequest) {
  const metadata = { projectId: args.projectId, permissionId: args.permissionId, decision: args.decision, reason: args.reason };
  return {
    message: { messageId: randomUUID(), role: "ROLE_USER", taskId: args.taskId,
      parts: [{ text: args.prompt ?? args.decision }], metadata },
    configuration: { returnImmediately: true },
  };
}

export async function* exchange(config: MeshConnection, args: A2ARequest, signal: AbortSignal, ready: () => boolean) {
  const { peerId, serviceName } = args;
  if (!/^[\w-]+$/.test(peerId) || !/^[\w-][\w.-]*$/.test(serviceName)) invalid();
  const access = new TaskAccess(peerId, "a2a", serviceName);
  const root = `/mesh/${peerId}/a2a/${serviceName}`;
  const send = (path: string, body?: object, stream = false) => {
    if (!ready()) throw new MeshError("UNREADY", "Refresh mesh discovery before calling A2A.");
    return requestNode(access, config, path, signal, body, stream);
  };
  try {
    const card = await json(await send(root + "/.well-known/agent-card.json"));
    if (!Array.isArray(card.supportedInterfaces)) invalid();
    const iface = card.supportedInterfaces.find(item => object(item) && (item.protocolBinding === "JSONRPC" || item.protocolBinding === "HTTP+JSON") && item.protocolVersion === "1.0");
    if (!object(iface) || typeof iface.url !== "string") invalid();
    // Never connect to a card's authority. The local node rewrites each interface under this service.
    const url = new URL(iface.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        (url.pathname !== root && !url.pathname.startsWith(root + "/")) || /%(?:2f|5c)/i.test(url.pathname)) invalid();
    const rest = iface.protocolBinding === "HTTP+JSON";
    const path = url.pathname + url.search;
    const endpoint = (suffix: string) => url.pathname.replace(/\/$/, "") + suffix + url.search;
    function unwrap(envelope: unknown, id: string) {
      if (rest && object(envelope)) return envelope;
      if (!object(envelope) || envelope.jsonrpc !== "2.0" || envelope.id !== id || !object(envelope.result)) invalid();
      return envelope.result;
    }
    async function rpc(method: string, params: Record<string, unknown>) {
      if (rest && method === "SendMessage") return json(await send(endpoint("/message:send"), params));
      if (rest && method === "GetTask" && typeof params.id === "string") {
        if (params.id === "." || params.id === "..") invalid();
        return json(await send(endpoint("/tasks/" + encodeURIComponent(params.id))));
      }
      const id = randomUUID();
      return unwrap(await json(await send(path, { jsonrpc: "2.0", id, method, params })), id);
    }
    let taskId = args.taskId;
    const submit = args.prompt || args.decision;
    if (submit && object(card.capabilities) && card.capabilities.streaming === true) {
      const id = randomUUID();
      const response = rest
        ? await send(endpoint("/message:stream"), message(args), true)
        : await send(path, { jsonrpc: "2.0", id, method: "SendStreamingMessage", params: message(args) }, true);
      const artifacts: unknown[] = [];
      let received = false;
      try {
        for await (const frame of frames(response)) {
          const result = unwrap(frame, id);
          if (object(result.message)) {
            const text = parts(result.message);
            if (!text || typeof result.message.messageId !== "string") invalid();
            yield { remoteTaskId: result.message.messageId, state: "completed", lastSummary: text.slice(0, 8192) } as A2AUpdate;
            return;
          }
          if (object(result.artifactUpdate)) {
            if (!received || result.artifactUpdate.taskId !== taskId) invalid();
            if (artifacts.length < 8) artifacts.push(result.artifactUpdate.artifact);
            continue;
          }
          const event = result.statusUpdate;
          const next = update(object(event) && received ? { id: event.taskId, status: event.status, artifacts } : result.task);
          if (taskId && next.remoteTaskId !== taskId) invalid();
          received = true;
          taskId = next.remoteTaskId;
          yield next;
          if (next.state !== "working" && next.state !== "submitted") return;
        }
      } catch (error) {
        // Only a lost connection allows polling. Never retry a rejected or malformed message.
        if (!received || signal.aborted || !["ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE", "ABORT_ERR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      if (!received) invalid();
    } else if (submit) {
      const result = await rpc("SendMessage", message(args));
      if (object(result.message)) {
        const text = parts(result.message);
        if (!text || typeof result.message.messageId !== "string") invalid();
        yield { remoteTaskId: result.message.messageId, state: "completed", lastSummary: text.slice(0, 8192) } as A2AUpdate;
        return;
      }
      const first = update(result.task);
      if (taskId && first.remoteTaskId !== taskId) invalid();
      taskId = first.remoteTaskId;
      yield first;
      if (first.state !== "working" && first.state !== "submitted") return;
    }
    if (!taskId) invalid();
    for (let attempt = 0; attempt < 120; attempt++) {
      if (attempt) await delay(Math.min(500 * 2 ** attempt, 15_000), undefined, { signal });
      const next = update(await rpc("GetTask", { id: taskId }));
      if (next.remoteTaskId !== taskId) invalid();
      yield next;
      if (next.state !== "working" && next.state !== "submitted") return;
    }
    throw new MeshError("UNREACHABLE", "A2A progress timed out. Reconcile the existing task.");
  } catch (error) {
    if (error instanceof MeshError) throw error;
    if (error instanceof SyntaxError) invalid();
    throw new MeshError("UNREACHABLE", "Check the mesh connection to the remote A2A service.");
  } finally {
    await access.revoke();
  }
}
