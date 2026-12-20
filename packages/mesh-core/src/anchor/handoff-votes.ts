import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { payloadDigest, sha256Schema } from "./envelope.js";
import { readOwnerFile, writeOwnerFile } from "./storage.js";
import { participant, receiptSchema } from "./checkpoint.js";
import { milestoneSchema } from "./ledger.js";

export function unavailable(): never {
  throw new MeshError("UNREADY", "Managed handoff requires an intact, agreeing majority.", 503);
}

export function fenced(): never {
  throw new MeshError("EPOCH_FENCED", "Managed authority has advanced.", 409);
}

const time = z.int().nonnegative();
const vote = z.strictObject({
  generation: time, previous: sha256Schema.nullable(),
  ledger: sha256Schema.nullable(), pending: z.boolean(), closed: z.literal(true).optional(),
  lease: z.strictObject({
    attemptId: z.uuid(), leaseId: z.uuid(), epoch: z.literal(1),
    leaseExpiresAt: time, graceUntil: time, protectMs: z.int().positive().optional(), budgetUntil: time, milestone: milestoneSchema.nullable(),
  }).nullable(),
  receipt: receiptSchema.nullable(), decision: sha256Schema.nullable(),
});
export type Vote = z.infer<typeof vote>;
const initial: Vote = { generation: 0, previous: null, ledger: null, pending: false,
  lease: null, receipt: null, decision: null };
const record = z.strictObject({ id: sha256Schema, domain: z.string(), vote, digest: sha256Schema });
type Voter = { domain: string; dir: string };

// Fixed, trusted, crash-only local witnesses. An exclusive lock is never stolen on timeout.
// No catch-up or new membership. A split write without an agreeing majority stops the experiment.
export class HandoffVotes {
  // Coalesce local lock contenders. Filesystem exclusion still applies across processes.
  private static queues = new Map<string, Promise<void>>();

  constructor(readonly id: string, private voters: Voter[], private available: (domain: string) => boolean) {}

  private async write({ dir, domain }: Voter, state: Vote, exclusive = false) {
    const fields = { id: this.id, domain, vote: state };
    if (!this.available(domain) || !await writeOwnerFile(join(dir, "vote.json"),
      { ...fields, digest: payloadDigest(fields) }, exclusive)) unavailable();
  }

  async provision() {
    for (const voter of this.voters) await this.write(voter, initial, true);
  }

  transact<T>(fn: (current: Vote, commit: (next: Vote) => Promise<void>) => Promise<T>) {
    const queues = HandoffVotes.queues;
    const work = (queues.get(this.id) ?? Promise.resolve()).then(() => this.locked(fn));
    const release = () => { if (queues.get(this.id) === pending) queues.delete(this.id); };
    const pending = work.then(release, release);
    queues.set(this.id, pending);
    return work;
  }

  private async locked<T>(fn: (current: Vote, commit: (next: Vote) => Promise<void>) => Promise<T>) {
    const locks: string[] = [];
    const groups = new Map<string, { current: Vote; voters: Voter[] }>();
    try {
      for (const voter of this.voters) {
        if (!this.available(voter.domain)) continue;
        const lock = join(voter.dir, "vote.lock");
        try { await mkdir(lock, { mode: 0o700 }); } catch { continue; }
        locks.push(lock);
        const row = await readOwnerFile(join(voter.dir, "vote.json"), record, 512 * 1024);
        if (!row) unavailable();
        const { digest, ...fields } = row;
        if (row.id !== this.id || row.domain !== voter.domain || digest !== payloadDigest(fields)) unavailable();
        const hash = payloadDigest(row.vote);
        const group = groups.get(hash) ?? { current: row.vote, voters: [] };
        group.voters.push(voter);
        groups.set(hash, group);
      }
      const majority = [...groups.values()].find(g => g.voters.length * 2 > this.voters.length);
      if (!majority || majority.current.pending) unavailable();
      let prior = majority.current;
      const commit = async (next: Vote) => {
        const value = vote.parse({ ...next, generation: prior.generation + 1, previous: payloadDigest(prior) });
        const writes = await Promise.allSettled(majority.voters.map(v => this.write(v, value)));
        if (writes.filter(w => w.status === "fulfilled").length * 2 <= this.voters.length) unavailable();
        prior = value;
      };
      return await fn(prior, commit);
    } finally {
      await Promise.all(locks.map(lock => rmdir(lock)));
    }
  }
}

/** The adapter must use linearizable reads and conditional writes on the pinned cluster. */
export interface RaftRegister {
  readonly clusterId: string;
  readonly voters: readonly { domain: string; memberId: string }[];
  read(key: string): Promise<{ value: string; revision: string } | null>;
  compareAndSet(key: string, revision: string | null, value: string,
    guard?: { protectMs: number } | { requireExpired: true }): Promise<string>;
}

const identifier = z.string().trim().min(1).max(256);
const membership = z.object({ clusterId: identifier,
  voters: z.array(z.strictObject({ domain: participant.shape.domain, memberId: identifier })).length(3) });
const raftRecord = record.omit({ domain: true });

function cluster(register: RaftRegister) {
  const pins = membership.parse(register);
  if (new Set(pins.voters.map(v => v.memberId)).size !== 3 ||
      new Set(pins.voters.map(v => v.domain)).size !== 3) unavailable();
  pins.voters.sort((a, b) => a.domain < b.domain ? -1 : 1);
  return payloadDigest(pins);
}

export class RaftVotes {
  readonly id: string;
  private readonly membership: string;

  constructor(private register: RaftRegister, private key: string, policy: string) {
    this.membership = cluster(register);
    this.id = payloadDigest({ policy, membership: this.membership });
  }

  private async write(revision: string | null, state: Vote, prior?: Vote) {
    if (cluster(this.register) !== this.membership) unavailable();
    const fields = { id: this.id, vote: state };
    const lease = state.lease;
    let guard: Parameters<RaftRegister["compareAndSet"]>[3];
    if (state.decision) guard = { requireExpired: true };
    else if (!state.pending && lease && (lease.leaseId !== prior?.lease?.leaseId ||
        lease.leaseExpiresAt > prior.lease.leaseExpiresAt)) {
      if (!lease.protectMs) unavailable();
      guard = { protectMs: lease.protectMs };
    }
    const next = await this.register.compareAndSet(this.key, revision,
      JSON.stringify({ ...fields, digest: payloadDigest(fields) }), guard);
    if (typeof next !== "string" || !next || next === revision) unavailable();
    return next;
  }

  static isInitial(state: Vote) {
    return payloadDigest(state) === payloadDigest(initial);
  }

  async provision() {
    await this.write(null, initial);
  }

  async transact<T>(fn: (current: Vote, commit: (next: Vote) => Promise<void>) => Promise<T>, inspectPending = false) {
    if (cluster(this.register) !== this.membership) unavailable();
    const row = await this.register.read(this.key);
    if (!row || typeof row.revision !== "string" || !row.revision ||
        typeof row.value !== "string" || Buffer.byteLength(row.value) > 512 * 1024) unavailable();
    let decoded;
    try { decoded = raftRecord.parse(JSON.parse(row.value)); } catch { unavailable(); }
    const { digest, ...fields } = decoded;
    if (fields.id !== this.id || digest !== payloadDigest(fields)) unavailable();
    if (fields.vote.pending && !inspectPending) throw new MeshError("UNREADY", "Raft mutation in progress.", 425);
    let prior = fields.vote;
    let revision = row.revision;
    return fn(prior, async next => {
      const value = vote.parse({ ...next, generation: prior.generation + 1, previous: payloadDigest(prior) });
      revision = await this.write(revision, value, prior);
      prior = value;
    });
  }
}
