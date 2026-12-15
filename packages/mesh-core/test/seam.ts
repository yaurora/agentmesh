import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type RequestListener } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { AgentMeshClient, type HostRuntimeAdapter, type ServiceType } from "../src/index.js";
import { clientCredentials, nodeCredentials, trustedCA } from "./certificates.js";

export class MemoryHost implements HostRuntimeAdapter {
  readonly runtimeName = "memory";
  providers = ["model"];

  prompts: string[][] = [];
  stopped: [string, boolean][] = [];
  stopFails = false;
  dead = false;
  async sendPrompt(id: string, prompt: string, behavior: string) { this.prompts.push([id, prompt, behavior]); }
  async getAgentStatus() { return { state: this.dead ? "closed" as const : "running" as const, git: { branch: "main" } }; }
  async getAgentActivity() { return { entries: ["activity"] }; }
  async cancelAgent(id: string, { archive }: { archive: boolean }) {
    if (this.stopFails) throw new Error("Cannot stop agent.");
    this.stopped.push([id, archive]);
  }

  wakeups: string[][] = [];
  async deliverWakeup(agentId: string, summary: string) { this.wakeups.push([agentId, summary]); }

  spawns: string[] = [];
  created: string[] = [];

  async createWorkspace({ projectId }: { projectId: string }) {
    this.created.push(projectId);
    return { workspaceId: "worktree-" + this.created.length, name: "test", cwd: "/test", projectId };
  }

  async spawnAgent({ workspaceId }: { workspaceId: string }) {
    this.spawns.push(workspaceId);
    return { workspaceId, agentId: "agent-" + this.spawns.length };
  }

  async listProjects() {
    return ["alpha", "beta", "private"].map(projectId => ({
      projectId, name: projectId, rootPath: "/private/" + projectId, remoteOrigin: "secret",
    }));
  }

  async listWorkspaces() {
    // Return mixed results so the bridge must independently enforce scope.
    return (await this.listProjects()).map(({ projectId }) => ({
      workspaceId: projectId + "-1", projectId, name: "work", branch: "main", cwd: "/private",
    }));
  }

  async getNodeCapabilities() {
    return {
      runtime: this.runtimeName, version: "1", providers: this.providers,
      profiles: [], allowlistedProjects: await this.listProjects(), supportsNativePairing: false,
    };
  }
}

export const secret = "fake-api-secret";
export const discoverRoute = "/mesh/service/discover";

export async function startNode(t: TestContext, transport: "unix" | "tcp", peerId = "local") {
  const dataDir = await mkdtemp(join(tmpdir(), "mesh-"));
  const socket = join(dataDir, "agentmesh.sock");
  const token = join(dataDir, "api-token");
  const host: HostRuntimeAdapter = new MemoryHost();
  const capabilities = await host.getNodeCapabilities();
  const catalog: Record<ServiceType, { peer_id: string; srv_name: string }[]> = {
    mcp: [{ peer_id: "builder", srv_name: capabilities.runtime }, { peer_id: "ops", srv_name: "logs" }],
    a2a: [{ peer_id: "builder", srv_name: "coding" }],
    acp: [{ peer_id: "ops", srv_name: "terminal" }],
    inference: capabilities.providers.map(srv_name => ({ peer_id: "builder", srv_name })),
  };
  const faults = new Map<string, { status: number; body?: unknown }>();
  const a2a = new Map<string, { port: number; token: string }>();
  const targets = new Map<string, { port: number; token: string }>();
  const requests: string[] = [];
  const handle: RequestListener = (req, res) => {
    const { pathname, searchParams } = new URL(req.url!, "http://localhost");
    requests.push(pathname);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const auth = req.headers["x-mesh-authentication"];
    if (req.headers.authorization) return send(400, {});
    if (transport === "tcp" ? auth !== `Bearer ${secret}` : auth !== undefined) return send(401, auth);
    const fault = faults.get(pathname);
    if (fault) return send(fault.status, fault.body ?? auth);
    const base = pathname.match(/^\/mesh\/[^/]+\/a2a\/[^/]+/)?.[0];
    const agent = base && a2a.get(base);
    if (agent && base) {
      const proxy = request({
        host: "127.0.0.1", port: agent.port, method: req.method!, path: "/a2a" + pathname.slice(base.length),
        headers: {
          authorization: "Bearer " + agent.token, "content-type": "application/json",
          accept: req.headers.accept ?? "application/json", "x-peer-id": "sender",
          "a2a-version": req.headers["a2a-version"] ?? "1.0",
        },
      }, upstream => {
        res.on("close", () => upstream.destroy());
        if (pathname === base + "/.well-known/agent-card.json" && upstream.statusCode === 200) {
          let body = "";
          upstream.on("data", chunk => { body += chunk; });
          upstream.on("end", () => {
            const card = JSON.parse(body);
            for (const entry of card.supportedInterfaces) {
              entry.url = "http://localhost" + base + new URL(entry.url).pathname.slice("/a2a".length);
            }
            send(200, card);
          });
        } else {
          res.writeHead(upstream.statusCode!, upstream.headers);
          upstream.pipe(res);
        }
      });
      proxy.on("error", () => send(502, {}));
      req.pipe(proxy);
      return;
    }
    const target = targets.get(pathname);
    if (target && req.method === "POST") {
      const proxy = request({
        host: "127.0.0.1", port: target.port, method: "POST", path: "/mcp",
        headers: {
          authorization: "Bearer " + target.token, "content-type": "application/json",
          accept: "application/json, text/event-stream", "x-peer-id": peerId,
        },
      }, upstream => {
        res.writeHead(upstream.statusCode!, upstream.headers);
        upstream.pipe(res);
      });
      proxy.on("error", () => send(502, {}));
      req.pipe(proxy);
      return;
    }
    if (req.method !== "GET") return send(400, {});
    if (pathname === "/healthz" || pathname === "/readyz") return res.end("ok");
    if (pathname === discoverRoute) {
      const type = searchParams.get("type");
      if (!type || !Object.hasOwn(catalog, type)) return send(400, {});
      const offset = Number(searchParams.get("offset"));
      const limit = Number(searchParams.get("limit") ?? 20);
      return send(200, catalog[type as ServiceType].slice(offset, offset + limit));
    }
    if (pathname === "/mesh/identity") return send(200, { peer_id: peerId, biscuit: "private" });
    const id = /^\/mesh\/peer\/([^/]+)\/evidence$/.exec(pathname)?.[1];
    if (id) return send(200, { peer_id: id, labels: { os: "linux", team: id === "builder" ? "dev" : "ops" } });
    return send(404, {});
  };

  const server = transport === "unix" ? createServer(handle) : createSecureServer({
    ...nodeCredentials, ca: trustedCA, requestCert: true, rejectUnauthorized: true,
  }, handle);

  t.after(async () => {
    if (server.listening) await promisify(server.close.bind(server))();
    await rm(dataDir, { recursive: true, force: true });
  });
  if (transport === "tcp") {
    for (const [name, contents] of Object.entries({
      "api-token": secret + "\n",
      "mesh-ca.pem": trustedCA,
      "mesh-client.pem": clientCredentials.cert,
      "mesh-client-key.pem": clientCredentials.key,
    })) {
      const path = join(dataDir, name);
      await writeFile(path, contents, { mode: 0o600 });
      if (process.platform === "win32") {
        await promisify(execFile)("icacls.exe", [path, "/inheritance:r", "/grant:r", process.env.USERNAME + ":F"]);
      }
    }
    server.listen(0, "127.0.0.1");
  } else {
    server.listen(socket);
  }
  await once(server, "listening");
  const address = server.address()!;
  if (typeof address === "string") await chmod(socket, 0o600);
  const client = new AgentMeshClient(typeof address === "string" ? { dataDir } : { dataDir, transport: "tcp", port: address.port });
  return { client, a2a, targets, requests, faults, catalog, socket, token, server, dataDir };
}
