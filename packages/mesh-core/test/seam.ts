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

  decisions: (string | undefined)[][] = [];
  async respondPermission(agentId: string, permissionId: string, decision: string, reason?: string) {
    this.decisions.push([agentId, permissionId, decision, reason]);
  }

  prompts: string[][] = [];
  stopped: [string, boolean][] = [];
  stopFails = false;
  dead = false;
  idle = false;
  authorizeLead?: NonNullable<import("../src/index.js").TaskHost["authorizeLead"]>;
  verifyIsolation?: NonNullable<import("../src/index.js").TaskHost["verifyIsolation"]>;
  disabled = new Set<string>();
  async sendPrompt(id: string, prompt: string, behavior: string) {
    if (this.disabled.has(id)) throw new Error("Execution fenced");
    this.prompts.push([id, prompt, behavior]);
  }
  async getAgentStatus() { return { state: this.dead ? "closed" as const : this.idle ? "idle" as const : "running" as const, git: { branch: "main" } }; }
  async getAgentActivity() { return { entries: ["activity"] }; }
  async cancelAgent(id: string, { archive }: { archive: boolean }) {
    if (this.stopFails) throw new Error("Cannot stop agent.");
    this.stopped.push([id, archive]);
  }

  wakeups: string[][] = [];
  async deliverWakeup(agentId: string, summary: string) { this.wakeups.push([agentId, summary]); }

  loseSpawnReply = false;
  spawns: string[] = [];
  launchPrompts: string[] = [];
  created: string[] = [];
  worktreePaths: string[] = [];

  async createWorkspace({ projectId }: { projectId: string }) {
    this.created.push(projectId);
    return { workspaceId: "worktree-" + this.created.length, name: "test", cwd: this.worktreePaths[this.created.length - 1] ?? "/test", projectId };
  }

  async hasCommit(projectId: string, baseCommit: string) {
    const facts: Awaited<ReturnType<HostRuntimeAdapter["getNodeCapabilities"]>> = await this.getNodeCapabilities();
    if (facts.placement?.bases?.[projectId] === baseCommit) return true;
    const cwd = this.worktreePaths[0];
    if (!cwd) return false;
    const result = await promisify(execFile)("git", ["-C", cwd, "rev-parse", "--verify", baseCommit + "^{commit}"]).catch(() => undefined);
    return result?.stdout.trim() === baseCommit;
  }
  async verifyBase(_workspace: unknown, base: string) { return base === "a".repeat(40); }
  async acceptsProvider(provider: string) { return this.providers[0] === provider; }
  async spawnAgent({ workspaceId, prompt }: { workspaceId: string; prompt?: string }) {
    this.launchPrompts.push(prompt ?? "");
    this.spawns.push(workspaceId);
    if (this.loseSpawnReply) throw new Error("Lost agent creation receipt");
    return { workspaceId, provider: this.providers[0]!, agentId: "agent-" + this.spawns.length };
  }

  async listProjects() {
    return ["alpha", "beta", "private"].map(projectId => ({
      projectId, name: projectId, rootPath: "/private/" + projectId, remoteOrigin: "secret",
    }));
  }

  async listWorkspaces() {
    // Return mixed results so the bridge must independently enforce scope.
    return [
      ...this.created.map((projectId, i) => ({ workspaceId: "worktree-" + (i + 1), name: "test", cwd: this.worktreePaths[i] ?? "/test", projectId })),
      ...(await this.listProjects()).map(({ projectId }) => ({
        workspaceId: projectId + "-1", projectId, name: "work", branch: "main", cwd: "/private",
      })),
    ];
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
    egress: [{ peer_id: "ops", srv_name: "api.example.org" }],
  };
  const faults = new Map<string, { status: number; body?: unknown }>();
  const a2a = new Map<string, { port: number; token: string }>();
  const targets = new Map<string, { port: number; token: string }>();
  const dropReply = new Set<string>();
  const scoped: string[] = [];
  const grants = new Map<string, { peer: string; service: string; tool?: string }>();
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
    const grant = typeof auth === "string" && grants.get(auth);
    if (grant) {
      scoped.push(grant.tool ?? grant.service);
      const [, targetPeer, protocol, service] = /^\/mesh\/([^/]+)\/(mcp|a2a)\/([^/]+)/.exec(pathname) ?? [];
      if (grant.peer !== targetPeer || grant.service !== protocol + "://" + service) return send(403, {});
    } else if (transport === "tcp" ? auth !== `Bearer ${secret}` : auth !== undefined) return send(401, auth);
    const fault = faults.get(pathname);
    if (fault) return send(fault.status, fault.body ?? auth);
    if (pathname.startsWith("/oauth/") && req.method === "POST") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const form = new URLSearchParams(body);
        if (pathname === "/oauth/revoke") return send(grants.delete("Bearer " + form.get("token")) ? 200 : 400, {});
        if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" || form.get("seal") !== "true") return send(400, {});
        const tar = JSON.parse(form.get("options")!);
        const ttl = Date.parse(tar.expire_time) - Date.now();
        if (!tar.target_peer_id || !(ttl > 0 && ttl <= 300_000) || tar.rules?.length !== 1) return send(400, {});
        const key = Buffer.from("credential-" + requests.length).toString("base64");
        const [rule] = tar.rules;
        grants.set("Bearer " + key, { peer: tar.target_peer_id, service: rule.allowed_services[0], tool: rule.operation?.allowed_tools?.[0] });
        send(200, { token_type: "Bearer", issued_token_type: "urn:agentmesh:params:oauth:token-type:biscuit",
          target_peer_id: tar.target_peer_id, access_token: key, expires_in: Math.ceil(ttl / 1000) });
      });
      return;
    }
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
              const scheme = transport === "tcp" ? "https" : "http";
              entry.url = scheme + "://" + req.headers.host + base + new URL(entry.url).pathname.slice("/a2a".length);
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
        if (grant && grant.tool && req.headers["mcp-protocol-version"] && upstream.statusCode === 200 && dropReply.delete(grant.tool)) {
          upstream.resume();
          return res.destroy();
        }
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
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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
  return { client, scoped, dropReply, grants, a2a, targets, requests, faults, catalog, socket, token, server, dataDir };
}
