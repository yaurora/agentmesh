import {
  createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify,
} from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import type { PeerAccess } from "../mcp/access.js";
import { checkOwnerOnly } from "../windows-acl.js";

const peerIdSchema = z.string().regex(/^[\w-]{1,128}$/);
const scopeSchema = z.string().regex(/^[\w.:/-]{1,256}$/);
const changeIdSchema = z.string().regex(/^[\w-]{1,128}$/);
const kindSchema = z.enum(["evidence", "proposal", "resolution", "team-field", "memory", "machine-removed"]);

export const teamStateChangeSchema = z.strictObject({
  id: changeIdSchema,
  scope: scopeSchema,
  kind: kindSchema,
  authorPeerId: peerIdSchema,
  authorPublicKey: z.string().min(32).max(2048),
  parents: z.array(changeIdSchema).max(64),
  payload: z.record(z.string(), z.unknown()),
  recordedAt: z.number().int().nonnegative(),
  signature: z.string().min(32).max(512),
});

const persistedReplicaSchema = z.strictObject({
  changes: z.array(teamStateChangeSchema),
  acknowledgements: z.record(changeIdSchema, z.array(peerIdSchema)),
  peerKeys: z.record(peerIdSchema, z.string()),
  quarantineDecisions: z.record(changeIdSchema, z.enum(["accepted", "rejected"])),
});

const syncRequestSchema = z.strictObject({
  scope: scopeSchema,
  knownIds: z.array(changeIdSchema).max(4096).default([]),
  changes: z.array(teamStateChangeSchema).max(512).default([]),
});

const syncReplySchema = z.strictObject({
  scope: scopeSchema,
  acceptedIds: z.array(changeIdSchema),
  rejectedCount: z.number().int().nonnegative(),
  missingChanges: z.array(teamStateChangeSchema),
});

export type TeamStateChange = z.infer<typeof teamStateChangeSchema>;
export type TeamStateKind = z.infer<typeof kindSchema>;

export interface FieldConflict {
  entityId: string;
  field: string;
  competing: Array<{ changeId: string; authorPeerId: string; value: unknown }>;
}

export interface ScopeView {
  scope: string;
  evidence: TeamStateChange[];
  proposals: Map<string, TeamStateChange[]>;
  resolutions: Map<string, TeamStateChange[]>;
  fields: Map<string, Map<string, { changeId: string; authorPeerId: string; value: unknown }>>;
  fieldConflicts: FieldConflict[];
  memory: TeamStateChange[];
  quarantined: TeamStateChange[];
  removedPeers: Set<string>;
}

export interface TeamStateReplicaOptions {
  localPeerId: string;
  dataDir: string;
  access: PeerAccess;
  scopes: readonly string[];
}

function canonicalString(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalString).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + canonicalString(v)).join(",") + "}";
}

function signingBytes(change: Omit<TeamStateChange, "signature">): Buffer {
  return Buffer.from(canonicalString({
    id: change.id,
    scope: change.scope,
    kind: change.kind,
    authorPeerId: change.authorPeerId,
    authorPublicKey: change.authorPublicKey,
    parents: change.parents,
    payload: change.payload,
    recordedAt: change.recordedAt,
  }), "utf8");
}

async function loadOrCreateKeypair(path: string): Promise<{ publicKeyPem: string; privateKeyPem: string }> {
  const stat = await lstat(path).catch(err => { if (err.code !== "ENOENT") throw err; });
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1) throw new MeshError("FORBIDDEN", "Invalid team-state key permissions.", 403);
    if (process.platform === "win32") await checkOwnerOnly([path], "verify");
    else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) {
      throw new MeshError("FORBIDDEN", "Restrict team-state-key.json to the owner.", 403);
    }
    const parsed = z.strictObject({ publicKeyPem: z.string(), privateKeyPem: z.string() })
      .parse(JSON.parse(await readFile(path, "utf8")));
    return parsed;
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pair = {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, "", { flag: "wx", mode: 0o600 });
    if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
    await writeFile(temp, JSON.stringify(pair));
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
  return pair;
}

/**
 * ADR-0007 / #42 durable per-scope team-state replica.
 * Independent writers sign changes with Ed25519, exchange per scope over authenticated MCP,
 * merge causally without wall-clock bias, and never confer execution authority.
 */
export class TeamStateReplica {
  readonly localPeerId: string;
  readonly publicKeyPem: string;
  private readonly privateKeyPem: string;
  private readonly storePath: string;
  private readonly access: PeerAccess;
  private readonly scopes: Set<string>;
  private readonly changes = new Map<string, TeamStateChange>();
  private readonly acks = new Map<string, Set<string>>();
  private readonly peerKeys = new Map<string, string>();
  private readonly quarantineDecisions = new Map<string, "accepted" | "rejected">();
  private readonly listeners = new Set<(scope: string) => void>();
  private writes = Promise.resolve();

  private constructor(
    options: TeamStateReplicaOptions,
    keys: { publicKeyPem: string; privateKeyPem: string },
  ) {
    this.localPeerId = peerIdSchema.parse(options.localPeerId);
    this.publicKeyPem = keys.publicKeyPem;
    this.privateKeyPem = keys.privateKeyPem;
    this.storePath = join(options.dataDir, "team-state.json");
    this.access = options.access;
    this.scopes = new Set(options.scopes.map(s => scopeSchema.parse(s)));
    this.peerKeys.set(this.localPeerId, this.publicKeyPem);
  }

  static async open(options: TeamStateReplicaOptions) {
    const keys = await loadOrCreateKeypair(join(options.dataDir, "team-state-key.json"));
    const replica = new TeamStateReplica(options, keys);
    const stat = await lstat(replica.storePath).catch(err => { if (err.code !== "ENOENT") throw err; });
    if (stat) {
      if (!stat.isFile() || stat.nlink !== 1) throw new MeshError("FORBIDDEN", "Invalid team-state store permissions.", 403);
      if (process.platform === "win32") await checkOwnerOnly([replica.storePath], "verify");
      else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) {
        throw new MeshError("FORBIDDEN", "Restrict team-state.json to the owner.", 403);
      }
      const data = persistedReplicaSchema.parse(JSON.parse(await readFile(replica.storePath, "utf8")));
      for (const [peer, pem] of Object.entries(data.peerKeys)) replica.peerKeys.set(peer, pem);
      for (const ch of data.changes) replica.changes.set(ch.id, ch);
      for (const [id, peers] of Object.entries(data.acknowledgements)) replica.acks.set(id, new Set(peers));
      for (const [id, decision] of Object.entries(data.quarantineDecisions)) replica.quarantineDecisions.set(id, decision);
    }
    return replica;
  }

  subscribe(listener: (scope: string) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  addScope(scope: string) {
    this.scopes.add(scopeSchema.parse(scope));
  }

  hasScope(scope: string) {
    return this.scopes.has(scope);
  }

  trustPeerKey(peerId: string, publicKeyPem: string) {
    this.peerKeys.set(peerIdSchema.parse(peerId), publicKeyPem);
  }

  acknowledgements(changeId: string): string[] {
    return [...(this.acks.get(changeId) ?? [])].sort();
  }

  private persist(notifyScope?: string) {
    const next = this.writes.then(async () => {
      const payload = persistedReplicaSchema.parse({
        changes: [...this.changes.values()],
        acknowledgements: Object.fromEntries([...this.acks.entries()].map(([k, v]) => [k, [...v]])),
        peerKeys: Object.fromEntries(this.peerKeys.entries()),
        quarantineDecisions: Object.fromEntries(this.quarantineDecisions.entries()),
      });
      const temp = `${this.storePath}.${randomUUID()}`;
      try {
        await writeFile(temp, "", { flag: "wx", mode: 0o600 });
        if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
        await writeFile(temp, JSON.stringify(payload));
        await rename(temp, this.storePath);
      } finally {
        await rm(temp, { force: true });
      }
      if (notifyScope) {
        for (const fn of this.listeners) {
          try { fn(notifyScope); } catch { /* Listeners cannot fail durable writes. */ }
        }
      }
    });
    this.writes = next.then(() => {}, () => {});
    return next;
  }

  private scopeHeads(scope: string): string[] {
    const inScope = [...this.changes.values()].filter(c => c.scope === scope);
    const referenced = new Set<string>();
    for (const ch of inScope) for (const p of ch.parents) referenced.add(p);
    return inScope.filter(c => !referenced.has(c.id)).map(c => c.id).sort();
  }

  /** Durably append a signed local change before returning. */
  async append(input: {
    scope: string;
    kind: TeamStateKind;
    payload: Record<string, unknown>;
    parents?: string[] | undefined;
    recordedAt?: number | undefined;
  }): Promise<TeamStateChange> {
    const scope = scopeSchema.parse(input.scope);
    if (!this.scopes.has(scope)) throw new MeshError("FORBIDDEN", `Scope ${scope} is not held on this replica.`, 403);
    const parents = input.parents ? [...new Set(input.parents)].sort() : this.scopeHeads(scope);
    for (const p of parents) {
      const parent = this.changes.get(p);
      if (parent && parent.scope !== scope) {
        throw new MeshError("FORBIDDEN", "Team-state changes cannot reference parents outside their scope.", 403);
      }
    }
    const unsigned: Omit<TeamStateChange, "signature"> = {
      id: randomUUID(),
      scope,
      kind: kindSchema.parse(input.kind),
      authorPeerId: this.localPeerId,
      authorPublicKey: this.publicKeyPem,
      parents,
      payload: input.payload,
      recordedAt: input.recordedAt ?? Date.now(),
    };
    const sig = sign(null, signingBytes(unsigned), createPrivateKey(this.privateKeyPem)).toString("base64");
    const change = teamStateChangeSchema.parse({ ...unsigned, signature: sig });
    this.changes.set(change.id, change);
    await this.persist(scope);
    return change;
  }

  /** Record a causal machine-removal marker in a scope (concurrent writes from that machine become quarantined). */
  async recordRemoval(scope: string, removedPeerId: string) {
    return this.append({
      scope,
      kind: "machine-removed",
      payload: { removedPeerId: peerIdSchema.parse(removedPeerId) },
    });
  }

  /** Explicitly accept or reject a quarantined change from a removed machine. */
  async decideQuarantine(changeId: string, decision: "accepted" | "rejected") {
    const ch = this.changes.get(changeId);
    if (!ch) throw new MeshError("INVALID_RESPONSE", "Unknown quarantined change.");
    this.quarantineDecisions.set(changeId, decision);
    await this.persist(ch.scope);
  }

  private verifyChange(change: TeamStateChange, expectedScope: string): boolean {
    if (change.scope !== expectedScope) return false;
    // Author must be local or an admitted mesh machine (or already known removed peer for causal history)
    const authorKnown = change.authorPeerId === this.localPeerId || this.access.admits(change.authorPeerId) ||
      this.peerKeys.has(change.authorPeerId);
    if (!authorKnown) return false;
    // Pin / check author's Ed25519 public key so a forwarding peer cannot substitute authorship
    const pinned = this.peerKeys.get(change.authorPeerId);
    if (pinned && pinned !== change.authorPublicKey) return false;
    // Every already-known parent must belong to the same scope
    for (const p of change.parents) {
      const parent = this.changes.get(p);
      if (parent && parent.scope !== expectedScope) return false;
    }
    try {
      const { signature, ...unsigned } = change;
      const valid = verify(null, signingBytes(unsigned), createPublicKey(change.authorPublicKey), Buffer.from(signature, "base64"));
      if (!valid) return false;
      if (!pinned) this.peerKeys.set(change.authorPeerId, change.authorPublicKey);
      return true;
    } catch {
      return false;
    }
  }

  exportScope(scope: string, excludeIds: readonly string[] = []): TeamStateChange[] {
    if (!this.scopes.has(scope)) throw new MeshError("FORBIDDEN", `Scope ${scope} is not held on this replica.`, 403);
    const known = new Set(excludeIds);
    return [...this.changes.values()]
      .filter(c => c.scope === scope && !known.has(c.id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Apply validated remote changes idempotently (tolerates duplicates, partial, and reversed order). */
  async applyRemote(fromPeer: string, scope: string, rawChanges: readonly unknown[]): Promise<{ accepted: number; rejected: number; acceptedIds: string[] }> {
    if (!this.scopes.has(scope)) throw new MeshError("FORBIDDEN", `Scope ${scope} is not held on this replica.`, 403);
    if (fromPeer !== this.localPeerId && !this.access.admits(fromPeer)) {
      throw new MeshError("FORBIDDEN", "Caller is not an admitted mesh machine.", 403);
    }
    let accepted = 0;
    let rejected = 0;
    const acceptedIds: string[] = [];
    let dirty = false;

    for (const item of rawChanges) {
      const parsed = teamStateChangeSchema.safeParse(item);
      if (!parsed.success) { rejected++; continue; }
      const ch = parsed.data;
      if (this.changes.has(ch.id)) {
        acceptedIds.push(ch.id);
        continue;
      }
      if (!this.verifyChange(ch, scope)) { rejected++; continue; }
      this.changes.set(ch.id, ch);
      accepted++;
      acceptedIds.push(ch.id);
      dirty = true;
    }
    if (dirty) await this.persist(scope);
    return { accepted, rejected, acceptedIds };
  }

  /** Inbound MCP handler for `mesh_team_state_sync` on the authenticated bridge. */
  async receiveSync(caller: string, rawArgs: unknown) {
    if (!this.access.admits(caller)) {
      throw new MeshError("FORBIDDEN", "Caller is not an admitted mesh machine.", 403);
    }
    const req = syncRequestSchema.parse(rawArgs);
    if (!this.scopes.has(req.scope)) {
      throw new MeshError("FORBIDDEN", `Scope ${req.scope} is not authorized on this machine.`, 403);
    }
    const { rejected, acceptedIds } = await this.applyRemote(caller, req.scope, req.changes);
    const missingChanges = this.exportScope(req.scope, [...req.knownIds, ...req.changes.map(c => c.id)]);
    // Record that caller now holds every change it sent or knew about
    let ackDirty = false;
    for (const id of [...req.knownIds, ...acceptedIds]) {
      if (!this.changes.has(id)) continue;
      let set = this.acks.get(id);
      if (!set) { set = new Set(); this.acks.set(id, set); }
      if (!set.has(caller)) { set.add(caller); ackDirty = true; }
    }
    if (ackDirty) await this.persist();
    return syncReplySchema.parse({
      scope: req.scope,
      acceptedIds,
      rejectedCount: rejected,
      missingChanges,
    });
  }

  /** Outbound authenticated sync with a remote mesh machine for one scope. */
  async syncWith(client: AgentMeshClient, peerId: string, service: string, scope: string) {
    if (!this.scopes.has(scope)) {
      throw new MeshError("FORBIDDEN", `Local machine does not hold scope ${scope}.`, 403);
    }
    if (!this.access.admits(peerId)) {
      throw new MeshError("FORBIDDEN", `Peer ${peerId} is not an admitted mesh machine.`, 403);
    }
    const localChanges = this.exportScope(scope);
    const knownIds = localChanges.map(c => c.id);
    const reply = syncReplySchema.parse(await client.callMcp(peerId, service, "mesh_team_state_sync", {
      scope,
      knownIds,
      changes: localChanges,
    }));
    const applied = await this.applyRemote(peerId, scope, reply.missingChanges);
    let ackDirty = false;
    for (const id of reply.acceptedIds) {
      if (!this.changes.has(id)) continue;
      let set = this.acks.get(id);
      if (!set) { set = new Set(); this.acks.set(id, set); }
      if (!set.has(peerId)) { set.add(peerId); ackDirty = true; }
    }
    if (ackDirty) await this.persist(scope);
    return { sentAccepted: reply.acceptedIds.length, receivedAccepted: applied.accepted, rejected: applied.rejected + reply.rejectedCount };
  }

  /** Compute causal ancestors of a change within its scope. */
  private ancestors(changeId: string, scopeMap: Map<string, TeamStateChange>): Set<string> {
    const visited = new Set<string>();
    const stack = [changeId];
    while (stack.length) {
      const cur = stack.pop()!;
      const node = scopeMap.get(cur);
      if (!node) continue;
      for (const p of node.parents) {
        if (!visited.has(p)) {
          visited.add(p);
          stack.push(p);
        }
      }
    }
    return visited;
  }

  /** Deterministic causal projection of a scope — independent of arrival order and wall clocks. */
  view(scope: string): ScopeView {
    const scopeMap = new Map<string, TeamStateChange>();
    for (const ch of this.changes.values()) if (ch.scope === scope) scopeMap.set(ch.id, ch);

    // 1. Identify removed peers and causal ancestors of their removal markers
    const removedPeers = new Set<string>();
    const removalAncestors = new Map<string, Set<string>>();
    for (const ch of scopeMap.values()) {
      if (ch.kind !== "machine-removed") continue;
      const target = typeof ch.payload.removedPeerId === "string" ? ch.payload.removedPeerId : undefined;
      if (!target) continue;
      removedPeers.add(target);
      const anc = this.ancestors(ch.id, scopeMap);
      const existing = removalAncestors.get(target) ?? new Set<string>();
      for (const id of anc) existing.add(id);
      removalAncestors.set(target, existing);
    }

    // 2. Separate active vs quarantined changes from removed peers
    const active: TeamStateChange[] = [];
    const quarantined: TeamStateChange[] = [];
    for (const ch of [...scopeMap.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      if (removedPeers.has(ch.authorPeerId) && ch.kind !== "machine-removed") {
        const allowedBeforeRemoval = removalAncestors.get(ch.authorPeerId)?.has(ch.id) ?? false;
        const decision = this.quarantineDecisions.get(ch.id);
        if (!allowedBeforeRemoval && decision !== "accepted") {
          if (decision !== "rejected") quarantined.push(ch);
          continue;
        }
      }
      active.push(ch);
    }

    // 3. Project evidence, proposals, resolutions, team-fields, and memory deterministically
    const evidence: TeamStateChange[] = [];
    const rawProposals = new Map<string, TeamStateChange[]>();
    const resolutions = new Map<string, TeamStateChange[]>();
    const superseded = new Set<string>();
    const fieldEdits = new Map<string, TeamStateChange[]>();
    const memory: TeamStateChange[] = [];

    for (const ch of active) {
      if (ch.kind === "evidence") {
        evidence.push(ch);
      } else if (ch.kind === "proposal") {
        const taskId = String(ch.payload.taskId ?? "");
        const list = rawProposals.get(taskId) ?? [];
        list.push(ch);
        rawProposals.set(taskId, list);
      } else if (ch.kind === "resolution") {
        const taskId = String(ch.payload.taskId ?? "");
        const list = resolutions.get(taskId) ?? [];
        list.push(ch);
        resolutions.set(taskId, list);
        if (Array.isArray(ch.payload.supersedes)) {
          for (const id of ch.payload.supersedes) if (typeof id === "string") superseded.add(id);
        }
      } else if (ch.kind === "team-field") {
        const entityId = String(ch.payload.entityId ?? "");
        const field = String(ch.payload.field ?? "");
        const k = `${entityId}\0${field}`;
        const list = fieldEdits.get(k) ?? [];
        list.push(ch);
        fieldEdits.set(k, list);
      } else if (ch.kind === "memory") {
        memory.push(ch);
      }
    }

    const proposals = new Map<string, TeamStateChange[]>();
    for (const [taskId, list] of rawProposals.entries()) {
      proposals.set(taskId, list.filter(p => !superseded.has(p.id)));
    }

    // Field-level causal merge: find maximal (un-superseded) edits per (entityId, field)
    const fields = new Map<string, Map<string, { changeId: string; authorPeerId: string; value: unknown }>>();
    const fieldConflicts: FieldConflict[] = [];
    for (const [k, edits] of [...fieldEdits.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const [entityId, field] = k.split("\0") as [string, string];
      const ancCache = new Map(edits.map(e => [e.id, this.ancestors(e.id, scopeMap)]));
      const maximal = edits.filter(candidate =>
        !edits.some(other => other.id !== candidate.id && ancCache.get(other.id)!.has(candidate.id)),
      );
      if (maximal.length === 1) {
        const winner = maximal[0]!;
        let entityMap = fields.get(entityId);
        if (!entityMap) { entityMap = new Map(); fields.set(entityId, entityMap); }
        entityMap.set(field, { changeId: winner.id, authorPeerId: winner.authorPeerId, value: winner.payload.value });
      } else if (maximal.length > 1) {
        // Check if all concurrent edits wrote the exact same value
        const uniqueValues = new Set(maximal.map(m => canonicalString(m.payload.value)));
        if (uniqueValues.size === 1) {
          const winner = maximal[0]!;
          let entityMap = fields.get(entityId);
          if (!entityMap) { entityMap = new Map(); fields.set(entityId, entityMap); }
          entityMap.set(field, { changeId: winner.id, authorPeerId: winner.authorPeerId, value: winner.payload.value });
        } else {
          fieldConflicts.push({
            entityId,
            field,
            competing: maximal.map(m => ({ changeId: m.id, authorPeerId: m.authorPeerId, value: m.payload.value })),
          });
        }
      }
    }

    return { scope, evidence, proposals, resolutions, fields, fieldConflicts, memory, quarantined, removedPeers };
  }
}
