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
  skills: z.array(z.string().regex(/^[\w.:-]{1,64}$/)).max(64).optional(),
  verifiedAt: z.number().int().nonnegative().optional(),
});

const removedRecordSchema = z.strictObject({
  local: peerIdSchema,
  peerId: peerIdSchema,
  removedAt: z.number().int().nonnegative(),
  by: peerIdSchema,
});

const persistedSchema = z.strictObject({
  machines: z.array(machineRecordSchema).max(256),
  removed: z.array(removedRecordSchema.extend({ cleared: z.boolean().optional() })).max(512),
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
  machines: Map<string, MeshMachineRecord>;
  tombstones: Map<string, RemovedMachineRecord & { cleared?: boolean | undefined }>;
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
      for (const m of data.machines) store.machines.set(key(m.local, m.peerId), m);
      for (const r of data.removed) store.tombstones.set(key(r.local, r.peerId), r);
    }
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
      if (removal) tombstones.set(id, { ...removal, cleared: true });
    });
  }

  private persist(mutate: (draft: Membership) => void) {
    const next = this.writes.then(async () => {
      if (this.stopped) deny("Mesh machine store is closed.");
      const draft = { machines: new Map(this.machines), tombstones: new Map(this.tombstones) };
      mutate(draft);
      const payload = persistedSchema.parse({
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
      .filter(m => m.local === local && !this.tombstones.has(key(local, m.peerId)))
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
  async configure(input: Pick<MeshMachineRecord, "local" | "peerId" | "disconnected" | "projects" | "skills">) {
    const { local, peerId, ...changes } = machineRecordSchema.pick({
      local: true, peerId: true, disconnected: true, projects: true, skills: true,
    }).parse(input);
    await this.persist(({ machines }) => {
      const peers = this.requireLocal(local);
      const machine = machines.get(key(local, peerId));
      if (!machine) deny();
      const online = peers.find(p => p.peerId === peerId && p.services.some(s => s.name === machine.service));
      if (!online && changes.disconnected !== true) deny("Machine is offline.");
      if (changes.projects?.some(id => !this.options.getLocalProjects?.().includes(id))) deny("Choose an approved project.");
      const available = online?.labels.skills?.split(",").map(s => s.trim()) ?? [];
      if (changes.skills?.some(id => !available.includes(id))) deny("Choose an advertised skill.");
      machines.set(key(local, peerId), { ...machine, ...changes });
    });
  }

  blocksDispatch(peerId: string, projectId: string) {
    const local = this.localPeer();
    if (!local) return true;
    const id = key(local, peerId);
    const member = this.machines.get(id);
    return !this.admits(peerId) ||
      (!!member?.projects && !this.projectsFor(peerId).includes(projectId));
  }

  /** True if caller is an introduced mesh machine (or unmigrated accepted legacy link) and not removed. */
  admits(peerId: string): boolean {
    const local = this.localPeer();
    if (!local || peerId === local) return false;
    if (this.tombstones.has(key(local, peerId))) return false;
    if (this.machines.has(key(local, peerId))) return !this.machines.get(key(local, peerId))?.disconnected;
    return this.options.legacyLinks?.admits(peerId) ?? false;
  }

  /** App-introduced mesh machines access all local bound projects; legacy links keep their shares until introduced. */
  projectsFor(peerId: string): readonly string[] {
    const local = this.localPeer();
    if (!local || peerId === local) return [];
    if (this.tombstones.has(key(local, peerId))) return [];
    const machine = this.machines.get(key(local, peerId));
    if (machine) {
      if (machine.disconnected) return [];
      return [...new Set(this.options.getLocalProjects?.() ?? [])].filter(id => !machine.projects || machine.projects.includes(id));
    }
    return this.options.legacyLinks?.projectsFor(peerId) ?? [];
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
   * Discards any legacy ADR-0006 trust-level / per-pair share precedence once recorded.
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
    if (!reply.ok || reply.from !== peerId || reply.to !== local || reply.nonce !== nonce || reply.service !== service) {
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
      this.requireNotRemoved(local, peerId);
      draft.tombstones.delete(key(local, peerId));
      draft.machines.set(key(local, peerId), { ...draft.machines.get(key(local, peerId)), ...record });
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
      this.requireNotRemoved(local, peerId);
      draft.tombstones.delete(key(local, peerId));
      draft.machines.set(key(local, peerId), { ...draft.machines.get(key(local, peerId)), ...record });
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
        this.requireNotRemoved(local, caller);
        draft.tombstones.delete(key(local, caller));
        draft.machines.set(key(local, caller), { ...draft.machines.get(key(local, caller)), ...record });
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
