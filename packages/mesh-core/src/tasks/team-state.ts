import {
  createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify,
} from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import { receiverDecision, type PeerAccess } from "../mcp/access.js";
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
  quarantineDecisions: z.record(changeIdSchema, z.enum(["accepted", "rejected", "pending"])),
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

type LocalChange = {
  scope: string;
  kind: TeamStateKind;
  payload: Record<string, unknown>;
  parents?: string[] | undefined;
  recordedAt?: number | undefined;
};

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
  private changes = new Map<string, TeamStateChange>();
  private acks = new Map<string, Set<string>>();
  private peerKeys = new Map<string, string>();
  private quarantineDecisions = new Map<string, "accepted" | "rejected" | "pending">();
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
    return this.commit(undefined, draft => {
      const peer = peerIdSchema.parse(peerId);
      if (peer === draft.localPeerId && publicKeyPem !== draft.publicKeyPem)
        throw new MeshError("FORBIDDEN", "A peer key cannot replace the local identity.", 403);
      draft.peerKeys.set(peer, publicKeyPem);
      draft.dirty = true;
    });
  }

  acknowledgements(changeId: string): string[] {
    return [...(this.acks.get(changeId) ?? [])].sort();
  }

  // Never expose the draft to readers, subscribers or another writer before rename succeeds.
  private commit<T>(notifyScope: string | undefined, apply: (draft: TeamStateReplica) => T) {
    const next = this.writes.then(async () => {
      const draft = new TeamStateReplica({
        localPeerId: this.localPeerId, dataDir: dirname(this.storePath), access: this.access, scopes: [...this.scopes],
      }, { publicKeyPem: this.publicKeyPem, privateKeyPem: this.privateKeyPem });
      draft.changes = new Map(this.changes);
      draft.acks = structuredClone(this.acks);
      draft.peerKeys = new Map(this.peerKeys);
      draft.quarantineDecisions = new Map(this.quarantineDecisions);
      const result = apply(draft);
      if (!draft.dirty) return result;
      const payload = persistedReplicaSchema.parse({
        changes: [...draft.changes.values()],
        acknowledgements: Object.fromEntries([...draft.acks.entries()].map(([k, v]) => [k, [...v]])),
        peerKeys: Object.fromEntries(draft.peerKeys.entries()),
        quarantineDecisions: Object.fromEntries(draft.quarantineDecisions.entries()),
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
      this.changes = draft.changes;
      this.acks = draft.acks;
      this.peerKeys = draft.peerKeys;
      this.quarantineDecisions = draft.quarantineDecisions;
      if (notifyScope) {
        for (const fn of this.listeners) {
          try { fn(notifyScope); } catch { /* Listeners cannot fail durable writes. */ }
        }
      }
      return result;
    });
    this.writes = next.then(() => {}, () => {});
    return next;
  }

  private dirty = false;

  private scopeHeads(scope: string): string[] {
    const inScope = [...this.changes.values()].filter(c => c.scope === scope);
    const referenced = new Set<string>();
    for (const ch of inScope) for (const p of ch.parents) referenced.add(p);
    return inScope.filter(c => !referenced.has(c.id)).map(c => c.id).sort();
  }

  /** Durably append a signed local change before returning. */
  append(input: LocalChange) {
    return this.commit(input.scope, draft => draft.stageChange(input));
  }

  appendBatch(scope: string, changes: readonly Omit<LocalChange, "scope">[], checkCurrent: () => void) {
    return this.commit(scope, draft => {
      checkCurrent();
      for (const change of changes) draft.stageChange({ ...change, scope });
    });
  }

  private stageChange(input: LocalChange): TeamStateChange {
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
    this.dirty = true;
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
    await this.commit(ch.scope, draft => {
      draft.quarantineDecisions.set(changeId, decision);
      draft.dirty = true;
    });
  }

  private authorized(peer: string, scope: string) {
    const decision = receiverDecision(this.access, peer);
    return decision.admitted && (!scope.startsWith("project:") || decision.projects.includes(scope.slice("project:".length)));
  }

  private requireScope(peer: string, scope: string) {
    if (!this.scopes.has(scope) || !this.authorized(peer, scope)) {
      throw new MeshError("FORBIDDEN", "Peer is not authorized for this team-state scope.", 403);
    }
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

  private withheld(id: string) {
    const decision = this.quarantineDecisions.get(id);
    return decision === "pending" || decision === "rejected";
  }

  exportScope(scope: string, excludeIds: readonly string[] = []): TeamStateChange[] {
    if (!this.scopes.has(scope)) throw new MeshError("FORBIDDEN", `Scope ${scope} is not held on this replica.`, 403);
    const known = new Set(excludeIds);
    return [...this.changes.values()]
      .filter(c => c.scope === scope && !known.has(c.id) && !this.withheld(c.id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Apply validated remote changes idempotently (tolerates duplicates, partial, and reversed order). */
  async applyRemote(fromPeer: string, scope: string, rawChanges: readonly unknown[]): Promise<{ accepted: number; rejected: number; acceptedIds: string[] }> {
    const result = await this.commit(scope, draft => draft.stageRemote(fromPeer, scope, rawChanges));
    this.requireScope(fromPeer, scope);
    return result;
  }

  private stageRemote(fromPeer: string, scope: string, rawChanges: readonly unknown[]) {
    this.requireScope(fromPeer, scope);
    let accepted = 0;
    let rejected = 0;
    const acceptedIds: string[] = [];


    for (const item of rawChanges) {
      const parsed = teamStateChangeSchema.safeParse(item);
      if (!parsed.success) { rejected++; continue; }
      const ch = parsed.data;
      const existing = this.changes.get(ch.id);
      if (existing) {
        if (existing.scope !== scope || canonicalString(existing) !== canonicalString(ch) ||
            this.withheld(ch.id)) rejected++;
        else acceptedIds.push(ch.id);
        continue;
      }
      if (!this.verifyChange(ch, scope)) { rejected++; continue; }
      this.changes.set(ch.id, ch);
      // A trusted forwarding peer and a valid historical signature do not restore an author's grant.
      if (ch.authorPeerId !== this.localPeerId && !this.authorized(ch.authorPeerId, scope)) {
        this.quarantineDecisions.set(ch.id, "pending");
        this.dirty = true;
        rejected++;
        continue;
      }
      accepted++;
      acceptedIds.push(ch.id);
      this.dirty = true;
    }
    return { accepted, rejected, acceptedIds };
  }

  private acknowledge(peer: string, scope: string, ids: string[], notify = false) {
    return this.commit(notify ? scope : undefined, draft => {
      draft.requireScope(peer, scope);
      for (const id of ids) {
        if (draft.changes.get(id)?.scope !== scope || draft.withheld(id)) continue;
        const set = draft.acks.get(id) ?? new Set<string>();
        if (set.has(peer)) continue;
        set.add(peer);
        draft.acks.set(id, set);
        draft.dirty = true;
      }
    });
  }

  /** Inbound MCP handler for `mesh_team_state_sync` on the authenticated bridge. */
  async receiveSync(caller: string, rawArgs: unknown) {
    const req = syncRequestSchema.parse(rawArgs);
    this.requireScope(caller, req.scope);
    const { rejected, acceptedIds } = await this.applyRemote(caller, req.scope, req.changes);
    const missingChanges = this.exportScope(req.scope, [...req.knownIds, ...req.changes.map(c => c.id)]);
    // Record that caller now holds every change it sent or knew about
    await this.acknowledge(caller, req.scope, [...req.knownIds, ...acceptedIds]);
    this.requireScope(caller, req.scope);
    return syncReplySchema.parse({
      scope: req.scope,
      acceptedIds,
      rejectedCount: rejected,
      missingChanges,
    });
  }

  /** Outbound authenticated sync with a remote mesh machine for one scope. */
  async syncWith(client: AgentMeshClient, peerId: string, service: string, scope: string) {
    this.requireScope(peerId, scope);
    await this.access.refreshRemovals?.(peerId, service);
    this.requireScope(peerId, scope);
    const localChanges = this.exportScope(scope);
    const knownIds = localChanges.map(c => c.id);
    const reply = syncReplySchema.parse(await client.callMcp(peerId, service, "mesh_team_state_sync", {
      scope,
      knownIds,
      changes: localChanges,
    }));
    const sent = new Set(knownIds);
    if (reply.scope !== scope || reply.acceptedIds.some(id => !sent.has(id))) {
      throw new MeshError("FORBIDDEN", "Invalid team-state acknowledgement scope.", 403);
    }
    const applied = await this.applyRemote(peerId, scope, reply.missingChanges);
    await this.acknowledge(peerId, scope, reply.acceptedIds, true);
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
      if (ch.kind !== "machine-removed" || this.withheld(ch.id)) continue;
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
      const disposition = this.quarantineDecisions.get(ch.id);
      if (disposition === "rejected") continue;
      if (disposition === "pending") { quarantined.push(ch); continue; }
      if (removedPeers.has(ch.authorPeerId) && ch.kind !== "machine-removed") {
        const allowedBeforeRemoval = removalAncestors.get(ch.authorPeerId)?.has(ch.id) ?? false;
        if (!allowedBeforeRemoval && disposition !== "accepted") {
          quarantined.push(ch);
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
