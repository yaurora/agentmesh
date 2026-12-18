import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { payloadDigest, sha256Schema } from "./envelope.js";
import { readOwnerFile, writeOwnerFile } from "./storage.js";
import { receiptSchema } from "./checkpoint.js";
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
  ledger: sha256Schema.nullable(), pending: z.boolean(),
  lease: z.strictObject({
    attemptId: z.uuid(), leaseId: z.uuid(), epoch: z.literal(1),
    leaseExpiresAt: time, graceUntil: time, budgetUntil: time, milestone: milestoneSchema.nullable(),
  }).nullable(),
  receipt: receiptSchema.nullable(), decision: sha256Schema.nullable(),
});
export type Vote = z.infer<typeof vote>;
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
    const initial: Vote = { generation: 0, previous: null, ledger: null, pending: false,
      lease: null, receipt: null, decision: null };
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
