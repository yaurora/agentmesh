import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AgentMeshClient, MeshPeer } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import { checkOwnerOnly } from "../windows-acl.js";
import type { PeerAccess } from "./access.js";
import type { PeerLinks } from "./links.js";

const peerIdSchema = z.string().regex(/^[\w-]{1,128}$/);
const serviceSchema = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const serverIdSchema = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const methodSchema = z.enum(["registry", "notification", "migrated"]);

const machineRecordSchema = z.strictObject({
  local: peerIdSchema,
  peerId: peerIdSchema,
  serverId: serverIdSchema.optional(),
  name: z.string().min(1).max(128),
  service: serviceSchema,
  introducedAt: z.number().int().nonnegative(),
  introducedBy: methodSchema,
  disconnected: z.boolean().optional(),
  projects: z.array(z.string().regex(/^[\w.-]{1,128}$/)).max(256).optional(),
  executionProjects: z.array(z.string().regex(/^[\w.-]{1,128}$/)).max(256).optional(),
  skills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).optional(),
  verifiedAt: z.number().int().nonnegative().optional(),
});

const removedRecordSchema = z.strictObject({
  local: peerIdSchema,
  peerId: peerIdSchema,
  removedAt: z.number().int().nonnegative(),
  by: peerIdSchema,
});

const tombstoneSchema = removedRecordSchema.extend({
  cleared: z.boolean().optional(),
  readmitted: z.boolean().optional(),
  retiredRequestId: z.uuid().optional(),
});

type Grant = "none" | "read" | "run";
const persistedSchema = z.strictObject({
  localGrants: z.record(z.string(), z.enum(["none", "read", "run"])).default({}),
  machines: z.array(machineRecordSchema).max(256),
  removed: z.array(tombstoneSchema).max(512),
});

const introRequestSchema = z.strictObject({
  operation: z.enum(["challenge", "notify-intro", "accept-intro", "remove", "sync-removals"]),
  from: peerIdSchema,
  to: peerIdSchema,
  service: serviceSchema,
  sourceService: serviceSchema,
  nonce: z.uuid(),
  serverId: serverIdSchema.optional(),
  name: z.string().min(1).max(128).optional(),
  requestId: z.uuid().optional(),
  removedPeerId: peerIdSchema.optional(),
  removedAt: z.number().int().nonnegative().optional(),
});

const introReplySchema = z.strictObject({
  from: peerIdSchema,
  to: peerIdSchema,
  service: serviceSchema,
  sourceService: serviceSchema,
  nonce: z.uuid(),
  ok: z.boolean(),
  serverId: serverIdSchema.optional(),
  removed: z.array(z.strictObject({ peerId: peerIdSchema, removedAt: z.number().int().nonnegative(), by: peerIdSchema })).max(512).optional(),
});

export type MeshMachineRecord = z.infer<typeof machineRecordSchema>;
export type RemovedMachineRecord = z.infer<typeof removedRecordSchema>;
export type IntroMethod = z.infer<typeof methodSchema>;
type Membership = {
  localGrants: Map<string, Grant>;
  machines: Map<string, MeshMachineRecord>;
  tombstones: Map<string, z.infer<typeof tombstoneSchema>>;
};

export interface IntroNotification {
  local: string;
  peerId: string;
  serverId?: string | undefined;
  name: string;
  service: string;
  requestId: string;
  receivedAt: number;
}

export interface MeshMachinesOptions {
  legacyLinks?: PeerLinks | undefined;
  scopedProjects?: readonly string[];
  getLocalProjects?: (() => readonly string[]) | undefined;
  getLocalServerId?: (() => string | undefined) | undefined;
}

function key(local: string, peerId: string) {
  return `${local}:${peerId}`;
}

function deny(message = "Peer is not an admitted mesh machine."): never {
  throw new MeshError("FORBIDDEN", message, 403);
}

/**
 * ADR-0009 app-introduced mesh machines store and PeerAccess implementation.
 * Exchanges only verified peer/server identities over mTLS challenges — never credentials.
 */
export class MeshMachines implements PeerAccess {
  private localGrants: Membership["localGrants"] = new Map();
  private machines: Membership["machines"] = new Map();
  private tombstones: Membership["tombstones"] = new Map();
  private readonly pendingNotifications = new Map<string, IntroNotification>();
  private readonly outgoingNotifications = new Map<string, string>();
  private readonly notificationListeners = new Set<(note: IntroNotification) => void>();
  private readonly changeListeners = new Set<() => void>();
  private writes = Promise.resolve();
  private stopped = false;

  private constructor(
    private readonly client: AgentMeshClient,
    readonly service: string,
    private readonly path: string,
    private readonly options: MeshMachinesOptions,
  ) {}

  static async open(client: AgentMeshClient, service: string, dir: string, options: MeshMachinesOptions = {}) {
    const store = new MeshMachines(client, service, join(dir, "mesh-machines.json"), options);
    const stat = await lstat(store.path).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1) deny("Invalid mesh-machines store permissions.");
      if (process.platform === "win32") await checkOwnerOnly([store.path], "verify");
      else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) deny("Restrict mesh-machines.json to the owner.");
      const data = persistedSchema.parse(JSON.parse(await readFile(store.path, "utf8")));
      store.localGrants = new Map(Object.entries(data.localGrants));
      for (const m of data.machines) {
        if (store.machines.has(key(m.local, m.peerId))) deny();
        store.machines.set(key(m.local, m.peerId), m);
      }
      for (const r of data.removed) store.tombstones.set(key(r.local, r.peerId), r);
    }
    options.legacyLinks?.bindReceiver(store);
    return store;
  }

  stop() {
    this.stopped = true;
    return this.writes;
  }

  subscribe(listener: () => void) {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  onNotificationIntro(listener: (note: IntroNotification) => void) {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  private notifyChange() {
    for (const listener of this.changeListeners) {
      try { listener(); } catch { /* Listeners cannot break membership state. */ }
    }
  }

  private localPeer() {
    const snapshot = this.client.snapshot({ type: "mcp" });
    return !this.stopped && snapshot.ready ? snapshot.localPeerId : undefined;
  }

  private requireLocal(local: string) {
    const snapshot = this.client.snapshot({ type: "mcp" });
    if (this.stopped || !snapshot.ready || snapshot.localPeerId !== local) deny("Wait for mesh discovery on this host.");
    return snapshot.peers;
  }

  private requireNotRemoved(local: string, peerId: string) {
    const removal = this.tombstones.get(key(local, peerId));
    if (removal && !removal.cleared) deny("Machine was explicitly removed.");
  }

  /** Local operator action only. A new introduction is still required. */
  async clearRemoval(local: string, peerId: string) {
    this.requireLocal(local);
    const id = key(local, peerIdSchema.parse(peerId));
    await this.persist(({ tombstones }) => {
      // Allow a fresh introduction, but suppress legacy grants until it commits.
      const removal = tombstones.get(id);
      if (removal && !removal.cleared) tombstones.set(id, { ...removal, cleared: true });
    });
  }

  private persist(mutate: (draft: Membership) => void) {
    const next = this.writes.then(async () => {
      if (this.stopped) deny("Mesh machine store is closed.");
      const draft = { localGrants: new Map(this.localGrants), machines: new Map(this.machines), tombstones: new Map(this.tombstones) };
      mutate(draft);
      const payload = persistedSchema.parse({
        localGrants: Object.fromEntries(draft.localGrants),
        machines: [...draft.machines.values()],
        removed: [...draft.tombstones.values()],
      });
      const temp = `${this.path}.${randomUUID()}`;
      try {
        await writeFile(temp, "", { flag: "wx", mode: 0o600 });
        if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
        await writeFile(temp, JSON.stringify(payload));
        await rename(temp, this.path);
      } finally {
        await rm(temp, { force: true });
      }
      this.localGrants = draft.localGrants;
      this.machines = draft.machines;
      this.tombstones = draft.tombstones;
      for (const [id, removal] of this.tombstones) {
        if (removal.cleared) continue;
        this.pendingNotifications.delete(id);
        this.outgoingNotifications.delete(id);
      }
      this.notifyChange();
    });
    this.writes = next.then(() => {}, () => {});
    return next;
  }

  list(local: string): MeshMachineRecord[] {
    return [...this.machines.values()]
      .filter(m => m.local === local && !this.blocked(local, m.peerId))
      .map(m => structuredClone(m))
      .sort((a, b) => a.peerId.localeCompare(b.peerId));
  }

  removed(local: string): RemovedMachineRecord[] {
    return [...this.tombstones.values()]
      .filter(r => r.local === local && !r.cleared)
      .map(({ local, peerId, removedAt, by }) => ({ local, peerId, removedAt, by }))
      .sort((a, b) => b.removedAt - a.removedAt);
  }

  pendingIntros(local: string): IntroNotification[] {
    return [...this.pendingNotifications.values()].filter(n => n.local === local);
  }

  /** Local preferences can only narrow a verified membership. */
  async configure(input: Pick<MeshMachineRecord, "local" | "peerId" | "disconnected" | "projects" | "executionProjects" | "skills">) {
    const { local, peerId, ...changes } = machineRecordSchema.pick({
      local: true, peerId: true, disconnected: true, projects: true, executionProjects: true, skills: true,
    }).parse(input);
    await this.persist(({ machines }) => {
      const peers = this.requireLocal(local);
      const machine = machines.get(key(local, peerId));
      if (!machine) deny();
      const online = peers.find(p => p.peerId === peerId && p.services.some(s => s.name === machine.service));
      const narrowing = changes.projects?.every(id => this.projectsFor(peerId).includes(id)) ?? true;
      if (!online && (changes.disconnected === false || !narrowing)) deny("Machine is offline.");
      if (changes.projects?.some(id => !this.options.getLocalProjects?.().includes(id))) deny("Choose an approved project.");
      const shared = changes.projects ?? machine.projects ?? [];
      const executionProjects = changes.executionProjects ?? machine.executionProjects?.filter(id => shared.includes(id));
      if (executionProjects?.some(id => !shared.includes(id) || !this.options.getLocalProjects?.().includes(id) ||
          (!online && !machine.executionProjects?.includes(id)))) deny("Choose a shared project on a reachable machine.");
      const available = online?.labels.skills?.split(",").map(s => s.trim()) ?? [];
      if (changes.skills?.some(id => !available.includes(id))) deny("Choose an advertised skill.");
      machines.set(key(local, peerId), {
        ...machine,
        ...(changes.projects !== undefined && { projects: changes.projects }),
        ...(executionProjects !== undefined && { executionProjects }),
        ...(changes.skills !== undefined && { skills: changes.skills }),
        ...(changes.disconnected !== undefined && { disconnected: changes.disconnected }),
      });
    });
  }

  localAccess(project: string): Grant {
    const local = this.localPeer();
    if (!local || !this.options.getLocalProjects?.().includes(project)) return "none";
    // Existing Anchor installations keep their configured scope until explicitly restricted.
    return this.localGrants.get(key(local, project)) ?? (this.options.scopedProjects?.includes(project) ? "none" : "run");
  }

  /** Apply just this project's changes in one store write. Never replay an old grant after revocation. */
  async setProjectAccess(local: string, project: string, edits: readonly {
    peerId: string; before: Grant; after: Grant;
  }[]) {
    const legacy = this.options.legacyLinks;
    const shares: Array<{ peerId: string; service: string; requestId: string; projects: string[] }> = [];
    await this.persist(({ machines, localGrants }) => {
      const peers = this.requireLocal(local);
      if (!this.options.getLocalProjects?.().includes(project)) deny("Choose a bound project.");
      for (const { peerId, before, after } of edits) {
        if (peerId === local) {
          if (before !== this.localAccess(project)) deny("Local access changed.");
          localGrants.set(key(local, project), after);
          continue;
        }
        const link = legacy?.relationship(peerId);
        const machine = machines.get(key(local, peerId)) ?? (link?.admitted && link.requestId && this.admits(peerId) ? {
          local, peerId, service: link.service, name: this.peerLabel(local, peerId), introducedAt: Date.now(),
          introducedBy: "migrated" as const, projects: this.projectsFor(peerId), executionProjects: this.projectsFor(peerId),
        } : undefined);
        if (!machine) deny("Machine membership changed.");
        const projects = machine.projects ?? this.projectsFor(peerId);
        const runs = machine.executionProjects ?? [];
        const current = runs.includes(project) ? "run" : projects.includes(project) ? "read" : "none";
        if (before !== current) deny("Project access changed. Refresh before editing.");
        const expanding = before === "none" || after === "run";
        if (expanding && (!this.admits(peerId) ||
            !peers.some(p => p.peerId === peerId && p.services.some(s => s.name === machine.service)))) {
          deny("Reconnect this machine before granting access.");
        }
        const update = (ids: readonly string[], allow: boolean) =>
          allow ? [...new Set([...ids, project])] : ids.filter(id => id !== project);
        if (link?.admitted && link.requestId && after !== "none" && !link.projects.includes(project)) {
          shares.push({ peerId, service: link.service, requestId: link.requestId, projects: [...link.projects, project] });
        }
        machines.set(key(local, peerId), { ...machine, projects: update(projects, after !== "none"),
          executionProjects: update(runs, after === "run") });
      }
    });
    // The receiver gate is installed first. A legacy grant on its own would also permit execution.
    // If the legacy write fails, the local change remains durable. Reopen before retrying.
    for (const share of shares) {
      if (!legacy) deny("Legacy connection unavailable.");
      await legacy.act({ ...share, local, action: "access" });
    }
  }

  private blocked(local: string, peerId: string) {
    const removal = this.tombstones.get(key(local, peerId));
    return !!removal && !(removal.cleared && removal.readmitted);
  }

  /** Pairing can precede introduction, but cannot bypass removal or disconnection. */
  blocksPairing(peerId: string) {
    const local = this.localPeer();
    return !local || peerId === local || this.blocked(local, peerId) ||
      !!this.machines.get(key(local, peerId))?.disconnected;
  }

  /** Receiver-side admission never treats a host inventory as a peer grant. */
  decision(peerId: string) {
    const denied = { admitted: false, projects: [] };
    const local = this.localPeer();
    if (!local || peerId === local || this.blocked(local, peerId)) return denied;
    const id = key(local, peerId);
    const machine = this.machines.get(id);
    const link = this.options.legacyLinks?.relationship(peerId);
    if (machine?.disconnected || link === null || (link && (!link.admitted ||
        (machine && link.service !== machine.service)))) return denied;
    const inherited = link ? link.projects.filter(id => !this.options.scopedProjects?.includes(id)) : [];
    if (!machine) return link ? { admitted: true, projects: inherited } : denied;
    const retired = this.tombstones.get(id)?.retiredRequestId;
    const legacy = link && link.requestId !== retired ? link.projects : undefined;
    // A live legacy share is its own explicit allowlist. Never consult the union of other shares for it.
    if (!machine.projects) return { admitted: true, projects: legacy ? inherited : [] };
    const allowed = legacy ?? this.options.getLocalProjects?.() ?? [];
    return { admitted: true, projects: machine.projects.filter(id => allowed.includes(id)) };
  }

  admits(peerId: string) { return this.decision(peerId).admitted; }

  allowsLegacyRequest(peerId: string, requestId: string) {
    const local = this.localPeer();
    return !!local && this.tombstones.get(key(local, peerId))?.retiredRequestId !== requestId && this.admits(peerId);
  }

  projectsFor(peerId: string): readonly string[] { return this.decision(peerId).projects; }

  canExecute(peerId: string, projectId: string) {
    const local = this.localPeer();
    if (!local || !this.projectsFor(peerId).includes(projectId)) return false;
    if (this.options.getLocalProjects?.().includes(projectId) && this.localAccess(projectId) !== "run") return false;
    const machine = this.machines.get(key(local, peerId));
    // Legacy-only pairs retain their explicit ADR-0006 trust level. An introduced
    // installation always needs a separate local grant, including after re-entry.
    return machine ? !!machine.executionProjects?.includes(projectId) : !!this.options.legacyLinks?.admits(peerId);
  }

  blocksDispatch(peerId: string, projectId: string) {
    const local = this.localPeer();
    if (!local) return true;
    const decision = this.decision(peerId);
    // A legacy outbound target can have a different project ID from the local share.
    const machine = this.machines.get(key(local, peerId));
    if (!machine) return !decision.admitted || !!this.options.scopedProjects?.includes(projectId);
    return !decision.admitted || !decision.projects.includes(projectId) || !machine.executionProjects?.includes(projectId);
  }

  /** Refresh deletion evidence over the existing authenticated introduction channel before replay. */
  async refreshRemovals(peerId: string, service: string) {
    const local = this.localPeer();
    if (!local || !this.admits(peerId)) deny();
    const machine = this.machines.get(key(local, peerId));
    if (!machine) return; // ADR-0006 peers have no machine-introduction channel.
    if (machine.service !== service) deny();
    const nonce = randomUUID();
    const reply = introReplySchema.parse(await this.client.callMcp(peerId, machine.service, "mesh_machine_intro", {
      operation: "sync-removals", from: local, to: peerId, service: machine.service, sourceService: this.service, nonce,
    }));
    if (!reply.ok || reply.from !== peerId || reply.to !== local || reply.service !== machine.service ||
        reply.sourceService !== this.service || reply.nonce !== nonce || !reply.removed || !this.admits(peerId)) deny();
    const removals = reply.removed.filter(r => r.peerId !== peerId && r.peerId !== local &&
      (this.tombstones.get(key(local, r.peerId))?.removedAt ?? -1) < r.removedAt);
    if (removals.length) await this.persist(draft => {
      this.requireLocal(local);
      if (!this.admits(peerId)) deny();
      for (const r of removals) this.applyTombstone(draft, local, r.peerId, r.removedAt, r.by);
    });

    // One authenticated route is enough. The other host may not have a return route.
    const known = new Map(reply.removed.map(r => [r.peerId, r.removedAt]));
    for (const r of this.removed(local)) {
      if ((known.get(r.peerId) ?? -1) >= r.removedAt) continue;
      this.requireLocal(local);
      if (!this.admits(peerId)) deny();
      const nonce = randomUUID();
      const ack = introReplySchema.parse(await this.client.callMcp(peerId, service, "mesh_machine_intro", {
        operation: "remove", from: local, to: peerId, service, sourceService: this.service, nonce,
        removedPeerId: r.peerId, removedAt: r.removedAt,
      }));
      if (!ack.ok || ack.from !== peerId || ack.to !== local || ack.nonce !== nonce ||
          ack.service !== service || ack.sourceService !== this.service) deny();
    }
  }

  private recordIntroduction(draft: Membership, record: MeshMachineRecord) {
    const { local, peerId } = record;
    this.requireLocal(local);
    this.requireNotRemoved(local, peerId);
    const id = key(local, peerId);
    const old = draft.machines.get(id);
    if ((old?.serverId && record.serverId && old.serverId !== record.serverId) ||
        (old && old.service !== record.service)) deny("Machine identity changed.");
    const removal = draft.tombstones.get(id);
    if (removal && !removal.readmitted) {
      draft.tombstones.set(id, { ...removal, readmitted: true,
        retiredRequestId: this.options.legacyLinks?.relationship(peerId)?.requestId });
      draft.machines.set(id, { ...record, projects: [] });
    } else {
      draft.machines.set(id, { ...old, ...record });
    }
  }

  /** Filter discovery peers strictly to mesh machines and the local host (ADR-0009). */
  filterPeers(peers: readonly MeshPeer[], local: string): MeshPeer[] {
    return peers.filter(p => p.peerId === local || this.admits(p.peerId));
  }

  private peerLabel(local: string, peerId: string, fallback?: string) {
    const peer = this.client.snapshot().peers.find(p => p.peerId === peerId);
    const label = fallback || peer?.labels.hostname || peer?.labels.name || peer?.labels.host || peerId;
    return label.slice(0, 128);
  }

  /**
   * Record a mesh machine introduced by the Paseo app registry after confirming its live mTLS peer identity.
   * Existing local restrictions and legacy shares continue to constrain this peer.
   */
  async introduce(input: {
    local: string; peerId: string; serverId?: string | undefined; name?: string | undefined;
    service?: string | undefined; method?: IntroMethod | undefined;
  }): Promise<MeshMachineRecord> {
    const local = peerIdSchema.parse(input.local);
    const peerId = peerIdSchema.parse(input.peerId);
    const service = serviceSchema.parse(input.service ?? this.service);
    const method = methodSchema.parse(input.method ?? "registry");
    if (peerId === local) deny("Cannot introduce a host to itself.");
    this.requireNotRemoved(local, peerId);
    const peers = this.requireLocal(local);
    await this.client.refresh().catch(() => {});
    const discovered = this.client.snapshot({ type: "mcp" }).peers.find(
      p => p.peerId === peerId && p.services.some(s => s.name === service),
    ) ?? peers.find(p => p.peerId === peerId && p.services.some(s => s.name === service));
    if (!discovered) throw new MeshError("UNREADY", `Machine ${peerId} is not offering ${service} on the mesh.`, 503);

    const nonce = randomUUID();
    const challenge = {
      operation: "challenge" as const,
      from: local, to: peerId, service, sourceService: this.service, nonce,
      ...(this.options.getLocalServerId?.() ? { serverId: this.options.getLocalServerId() } : {}),
    };
    const reply = introReplySchema.parse(await this.client.callMcp(peerId, service, "mesh_machine_intro", challenge));
    if (!reply.ok || reply.from !== peerId || reply.to !== local || reply.nonce !== nonce || reply.service !== service ||
        reply.sourceService !== this.service || (input.serverId && reply.serverId && input.serverId !== reply.serverId)) {
      deny("Mesh peer challenge failed verification.");
    }

    const now = Date.now();
    const record: MeshMachineRecord = machineRecordSchema.parse({
      local,
      peerId,
      ...(input.serverId || reply.serverId ? { serverId: input.serverId ?? reply.serverId } : {}),
      name: this.peerLabel(local, peerId, input.name),
      service,
      introducedAt: now,
      introducedBy: method,
      verifiedAt: now,
    });
    await this.persist(draft => {
      this.recordIntroduction(draft, record);
      if (reply.removed) {
        for (const r of reply.removed) {
          if (r.peerId !== peerId && r.peerId !== local) {
            this.applyTombstone(draft, local, r.peerId, r.removedAt, r.by);
          }
        }
      }
    });
    return record;
  }

  /**
   * Supported-API fallback when globalThis app registry is unavailable:
   * sends an introduction notification request to the peer. Grants zero admission until accepted locally.
   */
  async requestNotificationIntro(input: {
    local: string; peerId: string; serverId: string; name?: string | undefined; service?: string | undefined;
  }) {
    const local = peerIdSchema.parse(input.local);
    const peerId = peerIdSchema.parse(input.peerId);
    const service = serviceSchema.parse(input.service ?? this.service);
    const serverId = serverIdSchema.parse(input.serverId);
    if (peerId === local) deny("Cannot introduce a host to itself.");
    this.requireLocal(local);
    this.requireNotRemoved(local, peerId);
    const nonce = randomUUID();
    const requestId = randomUUID();
    this.outgoingNotifications.set(key(local, peerId), requestId);
    let reply;
    try {
      reply = introReplySchema.parse(await this.client.callMcp(peerId, service, "mesh_machine_intro", {
        operation: "notify-intro",
        from: local, to: peerId, service, sourceService: this.service, nonce,
        serverId, requestId, name: this.peerLabel(local, local, input.name),
      }));
    } catch (error) {
      if (this.outgoingNotifications.get(key(local, peerId)) === requestId) {
        this.outgoingNotifications.delete(key(local, peerId));
      }
      throw error;
    }
    if (!reply.ok || reply.from !== peerId || reply.to !== local || reply.nonce !== nonce) {
      if (this.outgoingNotifications.get(key(local, peerId)) === requestId) {
        this.outgoingNotifications.delete(key(local, peerId));
      }
      deny("Notification introduction request was refused.");
    }
    return { peerId, requestId };
  }

  /**
   * Complete notification fallback locally on the receiving host after the owner opens the Paseo notification.
   */
  async acceptNotificationIntro(input: { local: string; peerId: string; requestId: string }): Promise<MeshMachineRecord> {
    const local = peerIdSchema.parse(input.local);
    const peerId = peerIdSchema.parse(input.peerId);
    const requestId = z.uuid().parse(input.requestId);
    const pending = this.pendingNotifications.get(key(local, peerId));
    if (!pending || pending.requestId !== requestId) deny("No matching pending introduction notification.");
    this.requireLocal(local);
    this.requireNotRemoved(local, peerId);
    const nonce = randomUUID();
    const reply = introReplySchema.parse(await this.client.callMcp(peerId, pending.service, "mesh_machine_intro", {
      operation: "accept-intro",
      from: local, to: peerId, service: pending.service, sourceService: this.service, nonce, requestId,
      ...(this.options.getLocalServerId?.() ? { serverId: this.options.getLocalServerId() } : {}),
    }));
    if (!reply.ok || reply.from !== peerId || reply.to !== local || reply.nonce !== nonce) {
      deny("Peer did not confirm notification introduction.");
    }
    const now = Date.now();
    const record: MeshMachineRecord = machineRecordSchema.parse({
      local, peerId, ...(pending.serverId ? { serverId: pending.serverId } : {}),
      name: pending.name, service: pending.service,
      introducedAt: now, introducedBy: "notification", verifiedAt: now,
    });
    await this.persist(draft => {
      this.recordIntroduction(draft, record);
    });
    if (this.pendingNotifications.get(key(local, peerId)) === pending) this.pendingNotifications.delete(key(local, peerId));
    return record;
  }

  /**
   * Explicitly remove a mesh machine locally and propagate removal to all reachable mesh machines.
   * Retained as a tombstone so offline machines learn of removal on reconnect.
   */
  async remove(input: { local: string; peerId: string }): Promise<RemovedMachineRecord> {
    const local = peerIdSchema.parse(input.local);
    const peerId = peerIdSchema.parse(input.peerId);
    if (peerId === local) deny("Cannot remove the local host from its own mesh.");
    const now = Date.now();
    const existing = this.machines.get(key(local, peerId));
    const targets = [...this.machines.values()].filter(m => m.local === local);

    let tombstone!: RemovedMachineRecord;
    await this.persist(draft => {
      const effectiveRemovedAt = Math.max(now, (draft.tombstones.get(key(local, peerId))?.removedAt ?? -1) + 1);
      this.applyTombstone(draft, local, peerId, effectiveRemovedAt, local);
      tombstone = { local, peerId, removedAt: effectiveRemovedAt, by: local };
    });

    // Propagate removal best-effort to the removed peer and every other reachable mesh machine.
    const notifyTargets = new Map<string, string>();
    for (const m of targets) notifyTargets.set(m.peerId, m.service);
    if (existing) notifyTargets.set(existing.peerId, existing.service);
    else notifyTargets.set(peerId, this.service);

    await Promise.allSettled([...notifyTargets.entries()].map(async ([targetPeer, service]) => {
      await this.client.callMcp(targetPeer, service, "mesh_machine_intro", {
        operation: "remove",
        from: local, to: targetPeer, service, sourceService: this.service,
        nonce: randomUUID(), removedPeerId: peerId, removedAt: tombstone.removedAt,
      });
    }));

    return tombstone;
  }

  private applyTombstone(draft: Membership, local: string, peerId: string, removedAt: number, by: string) {
    const id = key(local, peerId);
    const prior = draft.tombstones.get(id);
    if (prior && prior.removedAt >= removedAt) return;
    draft.machines.delete(id);
    draft.tombstones.set(id, removedRecordSchema.parse({ local, peerId, removedAt, by }));
  }

  /** Inbound MCP handler for mesh_machine_intro on the authenticated bridge. */
  async receive(caller: string, rawArgs: unknown) {
    const msg = introRequestSchema.parse(rawArgs);
    if (caller !== msg.from || msg.service !== this.service || caller === msg.to) deny();
    const local = this.localPeer();
    if (!local || local !== msg.to) deny();

    this.requireNotRemoved(local, caller);
    const localTombstones = this.removed(local).map(({ peerId, removedAt, by }) => ({ peerId, removedAt, by }));

    if (msg.operation === "challenge") {
      return introReplySchema.parse({
        from: local, to: caller, service: msg.service, sourceService: msg.sourceService,
        nonce: msg.nonce, ok: true,
        ...(this.options.getLocalServerId?.() ? { serverId: this.options.getLocalServerId() } : {}),
        removed: localTombstones,
      });
    }

    if (msg.operation === "notify-intro") {
      if (!msg.requestId) deny();
      const note: IntroNotification = {
        local,
        peerId: caller,
        ...(msg.serverId ? { serverId: msg.serverId } : {}),
        name: this.peerLabel(local, caller, msg.name),
        service: msg.sourceService,
        requestId: msg.requestId,
        receivedAt: Date.now(),
      };
      this.pendingNotifications.set(key(local, caller), note);
      for (const listener of this.notificationListeners) {
        try { listener(note); } catch { /* Notification listeners cannot break receipt. */ }
      }
      return introReplySchema.parse({
        from: local, to: caller, service: msg.service, sourceService: msg.sourceService,
        nonce: msg.nonce, ok: true,
      });
    }

    if (msg.operation === "accept-intro") {
      if (!msg.requestId || this.outgoingNotifications.get(key(local, caller)) !== msg.requestId) deny();
      const now = Date.now();
      const record: MeshMachineRecord = machineRecordSchema.parse({
        local, peerId: caller, ...(msg.serverId ? { serverId: msg.serverId } : {}),
        name: this.peerLabel(local, caller, msg.name), service: msg.sourceService,
        introducedAt: now, introducedBy: "notification", verifiedAt: now,
      });
      await this.persist(draft => {
        this.recordIntroduction(draft, record);
      });
      if (this.outgoingNotifications.get(key(local, caller)) === msg.requestId) this.outgoingNotifications.delete(key(local, caller));
      return introReplySchema.parse({
        from: local, to: caller, service: msg.service, sourceService: msg.sourceService,
        nonce: msg.nonce, ok: true,
      });
    }

    if (msg.operation === "remove") {
      if (!msg.removedPeerId || msg.removedAt === undefined) deny();
      // Only an admitted mesh machine may propagate removal (including self-revocation to the removed peer).
      if (!this.admits(caller)) deny();
      const targetToRemove = msg.removedPeerId === local ? caller : msg.removedPeerId;
      await this.persist(draft => {
        if (!this.admits(caller)) deny();
        this.applyTombstone(draft, local, targetToRemove, msg.removedAt!, caller);
      });
      return introReplySchema.parse({
        from: local, to: caller, service: msg.service, sourceService: msg.sourceService,
        nonce: msg.nonce, ok: true,
      });
    }

    // sync-removals
    if (!this.admits(caller)) deny();
    return introReplySchema.parse({
      from: local, to: caller, service: msg.service, sourceService: msg.sourceService,
      nonce: msg.nonce, ok: true, removed: localTombstones,
    });
  }
}
