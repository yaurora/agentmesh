import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { teamId } from "./runs.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const head = z.strictObject({
  runId: z.uuid(), owner: teamId, epoch: z.int().positive(), revision: z.int().positive(), digest,
});
const proposal = head.extend({ decision: digest });
const authorization = proposal.extend({ receiver: teamId, challenge: z.uuid() });
const changeOfOwner = z.strictObject({ from: teamId, to: teamId, epoch: z.int().positive(), revision: z.int().positive() });
const state = z.strictObject({ head, pending: authorization.optional(), transfers: z.array(changeOfOwner).default([]) });
export type Head = z.infer<typeof head>;
type Authorization = z.infer<typeof authorization>;

// Reference witness for the host harness (ADR-0005). One independent writer owns this directory.
// Its management methods are deliberately not reachable from the plugin or any peer RPC.
export class DecisionAuthority {
  private queue = Promise.resolve();
  private constructor(private file: string, private current: z.infer<typeof state>) {}

  static async initialize(directory: string, acknowledged: Head) {
    const file = join(directory, "authority.json");
    const initial = state.parse({ head: acknowledged });
    await writeFile(file, JSON.stringify(initial), { flag: "wx", mode: 0o600, flush: true });
    return new DecisionAuthority(file, initial);
  }

  static async open(directory: string) {
    const file = join(directory, "authority.json");
    return new DecisionAuthority(file, state.parse(JSON.parse(await readFile(file, "utf8"))));
  }

  async snapshot() {
    await this.queue;
    const saved = state.parse(JSON.parse(await readFile(this.file, "utf8")));
    if (!isDeepStrictEqual(saved, this.current)) throw new Error("Waiting for coordinator");
    return saved;
  }

  private change(update: (current: z.infer<typeof state>) => z.infer<typeof state> | undefined) {
    const result = this.queue.then(async () => {
      // A second management handle may reopen this directory after a restart.
      // An orphaned lock requires independent recovery, never a time-based lease.
      const lock = this.file + ".lock";
      const acquired = await mkdir(lock, { mode: 0o700 }).then(() => true, () => false);
      if (!acquired) return false;
      try {
        if (!isDeepStrictEqual(state.parse(JSON.parse(await readFile(this.file, "utf8"))), this.current)) return false;
        const next = update(this.current);
        if (!next) return false;
        const committed = state.parse(next);
        const tmp = this.file + "." + randomUUID();
        try {
          await writeFile(tmp, JSON.stringify(committed), { flag: "wx", mode: 0o600, flush: true });
          await rename(tmp, this.file);
          this.current = committed;
          return true;
        } finally { await rm(tmp, { force: true }); }
      } finally { await rmdir(lock); }
    });
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  // Only the trusted management plane can attest that the candidate holds this acknowledged record.
  transfer(acknowledged: Head, successor: string) {
    const expected = head.parse(acknowledged);
    return this.change(current => {
      if (current.pending || !isDeepStrictEqual(current.head, expected) || successor === expected.owner) return;
      const owner = teamId.parse(successor), epoch = expected.epoch + 1;
      return { head: { ...expected, owner, epoch }, transfers: [...current.transfers,
        { from: expected.owner, to: owner, epoch, revision: expected.revision }] };
    });
  }

  // A complete replicated intent or reconciled record must precede a new decision.
  advance(previous: Head, acknowledged: Head) {
    const expected = head.parse(previous), next = head.parse(acknowledged);
    return this.change(current => {
      if (current.pending || !isDeepStrictEqual(current.head, expected) || next.runId !== expected.runId ||
          next.owner !== expected.owner || next.epoch !== expected.epoch || next.revision !== expected.revision + 1 ||
          next.digest === expected.digest) return;
      return { head: next, transfers: current.transfers };
    });
  }

  // Only after independent storage confirms the complete record and the accepted effect is reconciled.
  acknowledge(input: Authorization, acknowledged: Head) {
    const receipt = authorization.parse(input);
    const next = head.parse(acknowledged);
    return this.change(current => {
      if (!isDeepStrictEqual(current.pending, receipt) || next.runId !== current.head.runId ||
          next.owner !== current.head.owner || next.epoch !== current.head.epoch ||
          next.revision !== current.head.revision + 1 || next.digest === current.head.digest) return;
      return { head: next, transfers: current.transfers };
    });
  }

  async commit(request: Authorization) {
    const pending = authorization.parse(request);
    const { receiver, challenge, decision, ...expected } = pending;
    const stored = await this.change(current => {
      if (current.pending || !isDeepStrictEqual(current.head, expected)) return;
      return { head: expected, pending, transfers: current.transfers };
    });
    return stored ? pending : undefined;
  }
}

// Caller identity and receiving host scope come from the authenticated host boundary.
export async function receiveDecision(context: { peerId: string; receiver: string; runId: string },
    input: unknown, witness: Pick<DecisionAuthority, "commit"> | undefined) {
  const waiting = { accepted: false, reason: "Waiting for coordinator" } as const;
  const parsed = proposal.safeParse(input);
  if (!parsed.success || !witness || parsed.data.owner !== context.peerId || parsed.data.runId !== context.runId)
    return waiting;
  const request = { ...parsed.data, receiver: context.receiver, challenge: randomUUID() };
  try {
    const reply = await witness.commit({ ...request });
    if (isDeepStrictEqual(reply, request)) return { accepted: true, receipt: request } as const;
  } catch { /* Unknown commit outcome must be reconciled by the witness. */ }
  return waiting;
}
