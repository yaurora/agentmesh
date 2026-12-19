import type { PeerAccess } from "./access.js";
import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import { checkOwnerOnly } from "../windows-acl.js";

const peer = z.string().regex(/^[\w-]{1,128}$/);
const serviceName = z.string().regex(/^[\w-][\w.-]{0,127}$/);
export const trustLevel = z.enum(["approval", "unattended"]);
export type TrustLevel = z.infer<typeof trustLevel>;
const fingerprints = z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(128);
const identity = { local: peer, peerId: peer, service: serviceName, localService: serviceName };
const phase = z.enum(["none", "incoming", "outgoing", "accepted", "mutual"]);
const consent = { phase, requestId: z.uuid().optional() };
const envelope = { from: peer, to: peer, service: serviceName, sourceService: serviceName, nonce: z.uuid() };
const challenge = z.strictObject({ ...envelope, operation: z.enum(["check", "offer", "accept", "withdraw"]), requestId: z.uuid().optional(),
  level: trustLevel.optional(), fingerprints: fingerprints.optional() });
const response = z.strictObject({ ...envelope, ...consent });
const events = ["Requested", "Received", "Approved", "Confirmed", "Declined", "Revoked", "Withdrawn", "Access updated"] as const;
const record = z.preprocess(value => {
  // Relationships saved before trust levels treated their project list as Full Access grants.
  if (value && typeof value === "object" && !("level" in value)) {
    const projects = (value as { projects?: unknown }).projects;
    return { ...value, level: Array.isArray(projects) && projects.length ? "unattended" : "approval" };
  }
  return value;
}, z.strictObject({
  ...identity, ...consent, level: trustLevel, projects: z.array(peer), name: z.string().max(128),
  fingerprints: fingerprints.optional(), declinedAt: z.number().optional(),
  history: z.array(z.strictObject({ at: z.number(), event: z.enum(events) })).max(8),
}).refine(r => (r.phase === "none") === !r.requestId));
type Row = z.infer<typeof record>;
type Event = Row["history"][number]["event"];
type Target = Pick<Row, "local" | "peerId" | "service">;
type Receiver = PeerAccess & { allowsLegacyRequest(peerId: string, requestId: string): boolean };
type Action = Target & {
  action: "check" | "connect" | "request" | "approve" | "decline" | "revoke" | "access";
  requestId?: string | undefined; projects?: string[] | undefined; level?: TrustLevel | undefined; fingerprints?: string[] | undefined;
};
type Check = { state: "trusted" | "connected" | "offline" | "denied"; at: number };
export type LinkChange = { row: Readonly<Row>; event: Event; remote: boolean };
const key = (r: Target) => [r.local, r.peerId, r.service].join(":");
const admitted = (r: Row) => r.phase === "accepted" || r.phase === "mutual";
const declineCooldown = 10 * 60_000;
function deny(): never {
  throw new MeshError("FORBIDDEN", "Refresh the machine and verify both peer IDs and the service.", 403);
}

export class PeerLinks {
  private readonly checks = new Map<string, Check>();
  private readonly rows = new Map<string, Row>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(change: LinkChange) => void>();
  private writes = Promise.resolve();
  private stopped = false;
  private receiver?: Receiver;

  bindReceiver(receiver: Receiver) {
    this.receiver = receiver;
  }

  private constructor(private client: AgentMeshClient, readonly service: string, private path: string) {}

  static async open(client: AgentMeshClient, service: string, dir: string) {
    const links = new PeerLinks(client, service, join(dir, "peer-links.json"));
    const stat = await lstat(links.path).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1) deny();
      if (process.platform === "win32") await checkOwnerOnly([links.path], "verify");
      else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) deny();
      for (const row of z.array(record).parse(JSON.parse(await readFile(links.path, "utf8")))) {
        if (row.localService !== service) continue;
        if (links.rows.has(key(row))) deny();
        links.rows.set(key(row), row);
      }
    }
    return links;
  }

  stop() { this.stopped = true; return this.writes; }

  subscribe(listener: (change: LinkChange) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private current(local: string) {
    const snapshot = this.client.snapshot({ type: "mcp" });
    if (this.stopped || !snapshot.ready || snapshot.localPeerId !== local) {
      this.checks.clear();
      deny();
    }
    return snapshot.peers;
  }

  private localPeer() {
    const snapshot = this.client.snapshot({ type: "mcp" });
    return !this.stopped && snapshot.ready ? snapshot.localPeerId : undefined;
  }

  private find(target: Target) {
    const { local, peerId, service } = target;
    return this.current(local).find(p => p.peerId === peerId && peerId !== local && p.services.some(s => s.name === service));
  }

  private row(target: Target): Row {
    const { local, peerId, service } = target;
    const labels = this.find(target)?.labels;
    return this.rows.get(key(target)) ?? { local, peerId, service, localService: this.service, phase: "none", level: "approval", projects: [],
      name: (labels?.hostname || labels?.name || labels?.host || peerId).slice(0, 128), history: [] };
  }

  // Serialize only disk transitions. Never hold a lock across reciprocal network calls.
  private save(before: Row, next: Row["phase"], event: Event, change: Partial<Pick<Row, "requestId" | "projects" | "level" | "fingerprints" | "declinedAt">> = {}, remote = false) {
    const write = this.writes.then(async () => {
      const id = key(before);
      if (this.stopped || (this.rows.get(id) ?? before) !== before) deny();
      const none = next === "none";
      const after = record.parse({ ...before, phase: next, requestId: none ? undefined : change.requestId ?? before.requestId,
        projects: none ? [] : change.projects ?? before.projects, level: change.level ?? before.level,
        fingerprints: next === "incoming" ? change.fingerprints ?? before.fingerprints : undefined,
        declinedAt: change.declinedAt ?? before.declinedAt,
        history: [...before.history, { at: Date.now(), event }].slice(-8) });
      const temp = this.path + "." + randomUUID();
      try {
        await writeFile(temp, "", { flag: "wx", mode: 0o600 });
        if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
        await writeFile(temp, JSON.stringify([...new Map(this.rows).set(id, after).values()]));
        await rename(temp, this.path);
      } finally { await rm(temp, { force: true }); }
      this.rows.set(id, after);
      if (after.phase !== before.phase || after.requestId !== before.requestId) this.checks.delete(id);
      for (const listener of this.listeners) try { listener({ row: after, event, remote }); } catch { /* Listeners cannot block consent. */ }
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
      if (!this.find(target) || !m.requestId || !m.level || row.phase !== "none") deny();
      // A recent decline answers without recording, so repeated requests cannot flood the owner.
      if (row.declinedAt && Date.now() - row.declinedAt < declineCooldown) return { from: m.to, to: caller, service: m.service,
        sourceService: m.sourceService, nonce: m.nonce, phase: "none" as const };
      row = await this.save(row, "incoming", "Received", { requestId: m.requestId, level: m.level, fingerprints: m.fingerprints ?? [], projects: [] }, true);
    } else if (m.operation === "accept") {
      if (!m.requestId || m.requestId !== row.requestId || row.phase !== "outgoing") deny();
      row = await this.save(row, "mutual", "Confirmed", {}, true);
    } else if (m.operation === "withdraw") {
      if (!m.requestId || m.requestId !== row.requestId) deny();
      row = await this.save(row, "none", row.phase === "outgoing" ? "Declined" : row.phase === "incoming" ? "Withdrawn" : "Revoked", {}, true);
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
    const { fingerprints: _, declinedAt: __, ...visible } = row;
    return { ...visible, state, validFor, at: proof?.at ?? row.history.at(-1)?.at ?? 0 };
  }

  list(local: string) {
    this.current(local);
    return [...this.rows.values()].filter(r => r.local === local).map(row => {
      const view = this.view(row);
      if ((["connected", "trusted"].includes(view.state) || row.phase !== "none") && Date.now() - view.at >= 15_000 && !this.pending.has(key(row)))
        void this.act({ ...row, action: "check" }).catch(() => this.checks.delete(key(row)));
      return view;
    });
  }

  /** Fingerprints sent with a pending incoming request, for local project suggestions only. */
  offered(target: Target) {
    const row = this.rows.get(key(target));
    return row?.phase === "incoming" ? row.fingerprints ?? [] : [];
  }

  /** Raw consent for the receiver. An authenticated peer ID cannot disambiguate two services. */
  relationship(peerId: string) {
    const local = this.localPeer();
    if (!local || peerId === local) return null;
    const matches = [...this.rows.values()].filter(r => r.local === local && r.peerId === peerId &&
      (r.phase !== "none" || r.history.length > 0));
    if (matches.length > 1) return null;
    const row = matches[0];
    return row && { service: row.service, requestId: row.requestId, admitted: admitted(row), projects: [...row.projects] };
  }

  admits(peerId: string) {
    const link = this.relationship(peerId);
    return !!link?.admitted && !!link.requestId && (this.receiver?.allowsLegacyRequest(peerId, link.requestId) ?? true);
  }

  projectsFor(peerId: string): string[] {
    const link = this.relationship(peerId);
    if (!link || !this.admits(peerId)) return [];
    const allowed = this.receiver?.projectsFor(peerId);
    return allowed ? link.projects.filter(id => allowed.includes(id)) : link.projects;
  }

  /** Every project currently shared with at least one accepted machine. */
  sharedProjects(): string[] {
    const local = this.localPeer();
    if (!local) return [];
    const peers = [...this.rows.values()].filter(r => r.local === local && admitted(r)).map(r => r.peerId);
    return [...new Set(peers.flatMap(peer => this.projectsFor(peer)))];
  }

  isCurrent(target: Target, requestId?: string) {
    const row = this.rows.get(key(target));
    return target.local === this.localPeer() && !!row && admitted(row) && this.admits(target.peerId) && (!requestId || row.requestId === requestId) && this.view(row).state === "trusted";
  }

  canLaunch(target: Target, project: string, requestId: string) {
    const row = this.rows.get(key(target));
    return this.isCurrent(target, requestId) && row!.level === "unattended" && this.projectsFor(target.peerId).includes(project);
  }

  async allowsUnattended(target: Target, project: string) {
    const row = this.rows.get(key(target));
    if (row?.level !== "unattended" || !row.projects.includes(project) || !["accepted", "mutual", "outgoing"].includes(row.phase)) return false;
    if (row.phase !== "outgoing" && !this.projectsFor(target.peerId).includes(project)) deny();
    // Each launch checks the opposite operator's current consent, even without an open map.
    const proof = await this.act({ ...target, action: "check" });
    if (proof.state !== "trusted" || proof.requestId !== row.requestId || this.stopped ||
        !row.requestId || !this.canLaunch(target, project, row.requestId)) deny();
    return row.requestId;
  }

  async act(target: Action) {
    // Local decisions never wait behind a network check. Other requests each need a fresh challenge.
    if (target.action === "decline" || target.action === "revoke") return this.exchange(target);
    if (target.action === "access") return this.share(target);
    const id = key(target);
    const previous = this.pending.get(id);
    const next = (previous ?? Promise.resolve()).then(async () => {
      if (target.action !== "connect") return this.exchange(target);
      const checked = await this.exchange({ ...target, action: "check" });
      if (checked.state === "denied") throw new MeshError("FORBIDDEN", "The machine refused the connection.", 403);
      if (checked.state === "offline") throw new MeshError("UNREADY", "The machine did not answer.", 503);
      return checked.phase === "none" ? this.exchange({ ...target, action: "request" }) : checked;
    });
    const done = next.then(() => {}, () => {});
    this.pending.set(id, done);
    try { return await next; }
    finally { if (this.pending.get(id) === done) this.pending.delete(id); }
  }

  // Sharing and lowering the level only narrow this host's own grant, so they work while the peer is offline.
  private async share(target: Action) {
    const row = this.rows.get(key(target));
    if (!row || !admitted(row) || !row.requestId || row.requestId !== target.requestId || !target.projects ||
        (target.level === "unattended" && row.level !== "unattended")) deny();
    this.current(target.local);
    await this.save(row, row.phase, "Access updated", { projects: target.projects, level: target.level ?? row.level });
    return this.view(this.rows.get(key(target))!);
  }

  private async exchange(target: Action) {
    const id = key(target);
    const { local, peerId, service, action } = target;
    let row = this.row(target);
    const removing = action === "decline" || action === "revoke";
    if (action === "request" && (row.phase !== "none" || this.view(row).state !== "connected" || !target.level)) deny();
    if (action === "approve" || removing) {
      if (!row.requestId || target.requestId !== row.requestId || (action !== "revoke" && row.phase !== "incoming")) deny();
    }
    if (removing) row = await this.save(row, "none", action === "decline" ? "Declined" : "Revoked",
      action === "decline" ? { declinedAt: Date.now() } : {});
    const requestId = action === "request" ? randomUUID() : target.requestId;
    try {
      await this.client.refresh();
      if (!this.find(row)) deny();
      const operation = removing ? "withdraw" : action === "request" ? "offer" : action === "approve" ? "accept" : "check";
      const message = { from: local, to: peerId, service, sourceService: this.service, nonce: randomUUID(), operation, requestId,
        ...(action === "request" && { level: target.level, fingerprints: target.fingerprints ?? [] }) };
      const reply = response.parse(await this.client.callMcp(peerId, service, "mesh_peer_trust", message));
      if (reply.from !== peerId || reply.to !== local || reply.nonce !== message.nonce || reply.service !== service ||
          reply.sourceService !== this.service || !this.find(row) || (this.rows.get(id) ?? row) !== row) deny();
      if (action === "request") {
        if (reply.phase === "none" && !reply.requestId) throw new MeshError("DECLINED", "The machine declined recently. Try again later.", 429);
        if (reply.phase !== "incoming" || reply.requestId !== requestId) deny();
        row = await this.save(row, "outgoing", "Requested", { requestId, level: target.level!, projects: target.projects ?? [] });
      } else if (action === "approve") {
        if (reply.phase !== "mutual" || reply.requestId !== requestId) deny();
        row = await this.save(row, "accepted", "Approved", { projects: target.projects ?? [] });
      } else if (row.requestId) {
        if (reply.requestId !== row.requestId) row = await this.save(row, "none", "Withdrawn", {}, true);
        else if (row.phase === "outgoing" && reply.phase === "accepted")
          row = await this.save(row, "mutual", "Confirmed", {}, true);
      }
      const trusted = row.requestId === reply.requestId && (row.phase === "mutual" && reply.phase === "accepted" ||
        row.phase === "accepted" && ["outgoing", "mutual"].includes(reply.phase));
      this.rows.set(id, row);
      this.checks.set(id, { state: trusted ? "trusted" : "connected", at: Date.now() });
    } catch (error) {
      const denied = error instanceof MeshError && (error.status === 401 || error.status === 403);
      if (!this.rows.has(id)) this.rows.set(id, row);
      const declined = error instanceof MeshError && error.code === "DECLINED";
      this.checks.set(id, { state: denied ? "denied" : declined ? "connected" : "offline", at: Date.now() });
      if (!removing && action !== "check") throw error;
    }
    return this.view(this.rows.get(id)!);
  }
}
