import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import { checkOwnerOnly } from "../windows-acl.js";

const peer = z.string().regex(/^[\w-]{1,128}$/);
const serviceName = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const identity = { local: peer, peerId: peer, service: serviceName, localService: serviceName };
const phase = z.enum(["none", "incoming", "outgoing", "accepted", "mutual"]);
const consent = { phase, requestId: z.uuid().optional() };
const envelope = { from: peer, to: peer, service: serviceName, sourceService: serviceName, nonce: z.uuid() };
const challenge = z.strictObject({ ...envelope, operation: z.enum(["check", "offer", "withdraw"]), requestId: z.uuid().optional() });
const response = z.strictObject({ ...envelope, ...consent });
const record = z.strictObject({
  ...identity, ...consent, projects: z.array(peer), name: z.string().max(128),
  history: z.array(z.strictObject({ at: z.number(), event: z.enum(["Requested", "Received", "Approved", "Confirmed", "Declined", "Revoked", "Withdrawn", "Access updated"]) })).max(8),
}).refine(r => (r.phase === "none") === !r.requestId);
type Row = z.infer<typeof record>;
type Target = Pick<Row, "local" | "peerId" | "service">;
type Action = Target & { action: "check" | "request" | "approve" | "decline" | "revoke" | "access"; requestId?: string | undefined; projects?: string[] | undefined };
type Check = { state: "trusted" | "connected" | "offline" | "denied"; at: number };
const key = (r: Target) => [r.local, r.peerId, r.service].join(":");
function deny(): never {
  throw new MeshError("FORBIDDEN", "Refresh the machine and verify both peer IDs and the service.", 403);
}

export class PeerLinks {
  private readonly checks = new Map<string, Check>();
  private readonly rows = new Map<string, Row>();
  private readonly pending = new Map<string, Promise<void>>();
  private writes = Promise.resolve();
  private stopped = false;

  private constructor(private client: AgentMeshClient, readonly service: string, private path: string) {}

  static async open(client: AgentMeshClient, service: string, dir: string) {
    const links = new PeerLinks(client, service, join(dir, "peer-links.json"));
    const stat = await lstat(links.path).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1) deny();
      if (process.platform === "win32") await checkOwnerOnly([links.path], "verify");
      else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) deny();
      for (const row of z.array(record).parse(JSON.parse(await readFile(links.path, "utf8")))) {
        if (row.localService === service) links.rows.set(key(row), row);
      }
    }
    return links;
  }

  stop() { this.stopped = true; return this.writes; }

  private current(local: string) {
    const snapshot = this.client.snapshot({ type: "mcp" });
    if (this.stopped || !snapshot.ready || snapshot.localPeerId !== local) {
      this.checks.clear();
      deny();
    }
    return snapshot.peers;
  }

  private find(target: Target) {
    const { local, peerId, service } = target;
    return this.current(local).find(p => p.peerId === peerId && peerId !== local && p.services.some(s => s.name === service));
  }

  private row(target: Target): Row {
    const { local, peerId, service } = target;
    const labels = this.find(target)?.labels;
    return this.rows.get(key(target)) ?? { local, peerId, service, localService: this.service, phase: "none", projects: [],
      name: (labels?.hostname || labels?.name || labels?.host || peerId).slice(0, 128), history: [] };
  }

  // Serialize only disk transitions. Never hold a lock across reciprocal network calls.
  private save(before: Row, next: Row["phase"], event: Row["history"][number]["event"], requestId?: string, projects = next === "none" ? [] : before.projects) {
    const write = this.writes.then(async () => {
      const id = key(before);
      if (this.stopped || (this.rows.get(id) ?? before) !== before) deny();
      const after = record.parse({ ...before, phase: next, requestId, projects,
        history: [...before.history, { at: Date.now(), event }].slice(-8) });
      const temp = this.path + "." + randomUUID();
      try {
        await writeFile(temp, "", { flag: "wx", mode: 0o600 });
        if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
        await writeFile(temp, JSON.stringify([...new Map(this.rows).set(id, after).values()]));
        await rename(temp, this.path);
      } finally { await rm(temp, { force: true }); }
      this.rows.set(id, after);
      this.checks.delete(id);
      return after;
    });
    this.writes = write.then(() => {}, () => {});
    return write;
  }

  async receive(caller: string, args: unknown) {
    const m = challenge.parse(args);
    if (caller !== m.from || m.service !== this.service || caller === m.to) deny();
    const target = { local: m.to, peerId: caller, service: m.sourceService };
    let row = this.row(target);
    if (m.operation === "offer") {
      if (!this.find(target) || !m.requestId || row.phase !== "none") deny();
      row = await this.save(row, "incoming", "Received", m.requestId);
    } else if (m.operation === "withdraw") {
      if (!m.requestId || m.requestId !== row.requestId) deny();
      row = await this.save(row, "none", "Withdrawn");
    }
    return { from: m.to, to: caller, service: m.service, sourceService: m.sourceService,
      nonce: m.nonce, phase: row.phase, requestId: row.requestId };
  }

  private view(row: Row) {
    const id = key(row);
    const proof = this.checks.get(id);
    if (proof && (!this.find(row) || Date.now() - proof.at >= 30_000)) this.checks.delete(id);
    const state: Check["state"] = this.checks.get(id)?.state ?? "offline";
    const validFor = proof ? Math.max(0, 30_000 - (Date.now() - proof.at)) : 0;
    return { ...row, state, validFor, at: proof?.at ?? row.history.at(-1)?.at ?? 0 };
  }

  list(local: string) {
    this.current(local);
    return [...this.rows.values()].filter(r => r.local === local).map(row => {
      const view = this.view(row);
      if (["connected", "trusted"].includes(view.state) && Date.now() - view.at >= 15_000 && !this.pending.has(key(row)))
        void this.act({ ...row, action: "check" }).catch(() => this.checks.delete(key(row)));
      return view;
    });
  }

  isCurrent(target: Target, requestId?: string) {
    const row = this.rows.get(key(target));
    return !this.stopped && !!row && (!requestId || row.requestId === requestId) && this.view(row).state === "trusted";
  }

  canLaunch(target: Target, project: string, requestId: string) {
    return this.isCurrent(target, requestId) && this.rows.get(key(target))!.projects.includes(project);
  }

  async allowsUnattended(target: Target, project: string) {
    const row = this.rows.get(key(target));
    if (!row?.projects.includes(project) || !["accepted", "mutual", "outgoing"].includes(row.phase)) return false;
    // Each launch checks the opposite operator's current consent, even without an open map.
    const proof = await this.act({ ...target, action: "check" });
    if (proof.state !== "trusted" || proof.requestId !== row.requestId || this.stopped ||
        this.rows.get(key(target))?.requestId !== row.requestId) deny();
    return row.requestId;
  }

  async act(target: Action) {
    // Never queue local withdrawal behind a network check. Other requests each need a fresh challenge.
    if (target.action === "decline" || target.action === "revoke") return this.exchange(target);
    const id = key(target);
    const previous = this.pending.get(id);
    const next = (previous ?? Promise.resolve()).then(() => this.exchange(target));
    const done = next.then(() => {}, () => {});
    this.pending.set(id, done);
    try { return await next; }
    finally { if (this.pending.get(id) === done) this.pending.delete(id); }
  }

  private async exchange(target: Action) {
    const id = key(target);
    const { local, peerId, service, action } = target;
    let row = this.row(target);
    const removing = action === "decline" || action === "revoke";
    if (action === "access" && (!row.requestId || row.requestId !== target.requestId || !target.projects ||
        !this.isCurrent(target, row.requestId))) deny();
    if (action === "request" && (row.phase !== "none" || this.view(row).state !== "connected")) deny();
    if (action === "approve" || removing) {
      if (!row.requestId || target.requestId !== row.requestId || (action !== "revoke" && row.phase !== "incoming")) deny();
    }
    if (removing) row = await this.save(row, "none", action === "decline" ? "Declined" : "Revoked");
    const requestId = action === "request" ? randomUUID() : target.requestId;
    try {
      await this.client.refresh();
      if (!this.find(row)) deny();
      const message = { from: local, to: peerId, service, sourceService: this.service, nonce: randomUUID(),
        operation: removing ? "withdraw" : action === "request" ? "offer" : "check", requestId };
      const reply = response.parse(await this.client.callMcp(peerId, service, "mesh_peer_trust", message));
      if (reply.from !== peerId || reply.to !== local || reply.nonce !== message.nonce || reply.service !== service ||
          reply.sourceService !== this.service || !this.find(row) || (this.rows.get(id) ?? row) !== row) deny();
      if (action === "request") {
        if (reply.phase !== "incoming" || reply.requestId !== requestId) deny();
        row = await this.save(row, "outgoing", "Requested", requestId, target.projects);
      } else if (action === "approve") {
        if (reply.phase !== "outgoing" || reply.requestId !== requestId) deny();
        row = await this.save(row, "accepted", "Approved", requestId, target.projects);
      } else if (row.requestId) {
        if (reply.requestId !== row.requestId) row = await this.save(row, "none", "Withdrawn");
        else if (row.phase === "outgoing" && reply.phase === "accepted")
          row = await this.save(row, "mutual", "Confirmed", row.requestId);
      }
      const trusted = row.requestId === reply.requestId && (row.phase === "mutual" && reply.phase === "accepted" ||
        row.phase === "accepted" && ["outgoing", "mutual"].includes(reply.phase));
      if (action === "access") {
        if (!trusted) deny();
        row = await this.save(row, row.phase, "Access updated", row.requestId, target.projects);
      }
      this.rows.set(id, row);
      this.checks.set(id, { state: trusted ? "trusted" : "connected", at: Date.now() });
    } catch (error) {
      const denied = error instanceof MeshError && (error.status === 401 || error.status === 403);
      if (!this.rows.has(id)) this.rows.set(id, row);
      this.checks.set(id, { state: denied ? "denied" : "offline", at: Date.now() });
      if (!removing && action !== "check") throw error;
    }
    return this.view(this.rows.get(id)!);
  }
}
