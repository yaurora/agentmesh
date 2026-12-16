import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MeshError } from "../client/errors.js";
import { DecisionAuthority, receiveDecision, type Head } from "./authority.js";
import { runSchema, teamId, validate } from "./runs.js";
import { plainText } from "./brief.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ref = teamId.refine(plainText);
const assignment = z.strictObject({
  taskId: ref, meshTaskId: ref, peerId: ref, executionId: ref, seq: z.int().nonnegative(),
  state: z.enum(["submitted", "working", "input_required", "failed", "completed", "canceled", "unreachable", "isolated", "retired"]),
  checkpointDigest: digest.optional(), provider: ref.optional(),
});
const hold = z.strictObject({ key: ref, meshTaskId: ref, peerId: ref });
const operation = z.strictObject({
  key: ref, kind: z.enum(["dispatch", "notify", "lead", "worker", "effect", "approve"]),
  receiver: ref, taskId: ref, payloadDigest: digest.optional(),
});
const history = operation.extend({
  epoch: z.int().positive(), revision: z.int().positive(), phase: z.enum(["prepared", "confirmed", "unsent"]),
  prior: ref.optional(), receipt: ref.optional(),
});
const recordSchema = z.strictObject({
  plan: runSchema, reconciledEpoch: z.int().positive().optional(),
  attempts: z.array(assignment), reservations: z.array(hold), claims: z.array(hold),
  decisions: z.array(z.strictObject({ key: ref, actor: ref, revision: z.int().positive() })),
  effects: z.array(z.strictObject({ key: ref, taskId: ref, receipt: ref.optional() })),
  questions: z.array(z.string().min(1).max(320).refine(plainText)),
  evidence: z.array(z.strictObject({ taskId: ref, meshTaskId: ref, digest })),
  notifications: z.array(ref), operations: z.array(history),
});
const grant = z.strictObject({
  runId: z.uuid(), source: teamId, replica: teamId, residency: teamId, expiresAt: z.int().positive(),
  readers: z.array(teamId), successors: z.array(teamId),
});
export type RunRecord = z.output<typeof recordSchema>;
export type Attempt = z.output<typeof assignment>;
type Operation = z.output<typeof operation>;
type Result = { receipt: string; record?: RunRecord };
type Snapshot = Awaited<ReturnType<DecisionAuthority["snapshot"]>>;
export type RunProtectionStatus = {
  state: "verified" | "reconciling" | "incomplete" | "waiting";
  owner?: string;
  acknowledged?: number;
  transfers?: Snapshot["transfers"];
};

// Management plane only. These capabilities never originate in RPC arguments.
// Each directory is controlled by a different host outside the assigning machine.
export interface ProtectionHost {
  authorityDirectory: string;
  replicaDirectory: string;
  replica: string;
  residency: string;
  grant(): z.output<typeof grant> | undefined;
  authorize(peer: string, operation: Operation): Promise<boolean>;
  observe(attempt: Attempt): Promise<Attempt | undefined>;
  verifyHold(input: z.output<typeof hold>): Promise<boolean>;
  receipt(key: string): Promise<string | undefined>;
  recoverAssignment?(key: string): Promise<Result | undefined>;
}

function wait(): never {
  throw new MeshError("FORBIDDEN", "Waiting for coordinator", 403);
}
function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseRecord(value: unknown) {
  const record = recordSchema.parse(value);
  validate(record.plan);
  const tasks = new Set(record.plan.tasks.map(t => t.id));
  const attempts = new Map(record.attempts.map(a => [a.meshTaskId, a]));
  if (!plainText(JSON.stringify(record.plan)) || attempts.size !== record.attempts.length ||
      record.attempts.some(a => !tasks.has(a.taskId)) ||
      [...record.claims, ...record.reservations].some(h => attempts.get(h.meshTaskId)?.peerId !== h.peerId) ||
      record.evidence.some(e => attempts.get(e.meshTaskId)?.taskId !== e.taskId) ||
      record.effects.some(e => !tasks.has(e.taskId)) ||
      record.operations.some(o => !tasks.has(o.taskId) || (o.phase === "confirmed") !== !!o.receipt) ||
      new Set(record.operations.map(o => o.key)).size !== record.operations.length) wait();
  return record;
}

function permit(host: ProtectionHost, peer: string, runId: string) {
  const checked = grant.safeParse(host.grant());
  if (!checked.success || checked.data.runId !== runId || checked.data.source === host.replica ||
      checked.data.replica !== host.replica || checked.data.residency !== host.residency ||
      checked.data.expiresAt <= Date.now() || !checked.data.readers.includes(peer)) wait();
  return checked.data;
}

async function read(host: ProtectionHost, id: string) {
  const bytes = await readFile(join(host.replicaDirectory, digest.parse(id) + ".run"), "utf8");
  const record = parseRecord(JSON.parse(bytes));
  if (hash(record) !== id) wait();
  return record;
}

async function persist(host: ProtectionHost, peer: string, input: RunRecord) {
  const record = parseRecord(input);
  const access = permit(host, peer, record.plan.id);
  if (record.plan.owner !== access.source || peer === host.replica) wait();
  const id = hash(record);
  const path = join(host.replicaDirectory, id + ".run"), tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(record), { flag: "wx", flush: true, mode: 0o600 });
    await rename(tmp, path);
    await read(host, id);
    permit(host, peer, record.plan.id);
    return id;
  } finally { await rm(tmp, { force: true }); }
}

export class ProtectedRun {
  private constructor(private host: ProtectionHost, private authority: DecisionAuthority) {}

  static async initialize(host: ProtectionHost, initial: RunRecord) {
    const { id: runId, owner } = initial.plan;
    const digest = await persist(host, owner, initial);
    return new ProtectedRun(host, await DecisionAuthority.initialize(host.authorityDirectory,
      { runId, owner, digest, epoch: 1, revision: 1 }));
  }

  static async open(host: ProtectionHost) {
    return new ProtectedRun(host, await DecisionAuthority.open(host.authorityDirectory));
  }

  private async load(peer: string) {
    const state = await this.authority.snapshot();
    const { head } = state;
    const access = permit(this.host, peer, head.runId);
    const record = await read(this.host, head.digest).catch(() => wait());
    if (record.plan.id !== head.runId || record.plan.owner !== access.source ||
        !isDeepStrictEqual(state, await this.authority.snapshot())) wait();
    permit(this.host, peer, head.runId);
    const pending = state.pending && record.operations.find(o => o.phase === "prepared" && hash(o) === state.pending!.decision);
    if (state.pending && !pending) wait();
    return { state, record, pending };
  }

  async inspect(peer: string) {
    const { state: { head, transfers }, record, pending } = await this.load(peer);
    return { head, transfers, record, pending };
  }

  async status(peer: string, runId?: string): Promise<RunProtectionStatus> {
    try {
      const { head, transfers } = await this.authority.snapshot();
      if (runId !== undefined && head.runId !== runId) wait();
      permit(this.host, peer, head.runId);
      const verified = await this.inspect(peer).catch(() => undefined);
      permit(this.host, peer, head.runId);
      if (!verified || !isDeepStrictEqual(verified.head, head))
        return { state: "incomplete", acknowledged: head.revision };
      const unsettled = verified.pending || (verified.record.reconciledEpoch ?? 1) !== head.epoch ||
        verified.record.effects.some(effect => !effect.receipt);
      return { state: unsettled ? "reconciling" : "verified", owner: head.owner,
        acknowledged: head.revision, transfers };
    } catch { return { state: "waiting" }; }
  }

  async transfer(successor: string, expected: Head) {
    const { state } = await this.load(successor);
    const { head } = state;
    const access = permit(this.host, successor, head.runId);
    if (!access.successors.includes(successor) || successor === this.host.replica ||
        !isDeepStrictEqual(expected, head) || !await this.authority.transfer(head, successor)) wait();
  }

  async reconcile(peer: string) {
    const { state, pending, record: original } = await this.load(peer);
    let record = original;
    const { head } = state;
    const access = permit(this.host, peer, head.runId);
    // Pending send blocks transfer. Only management evidence may settle it,
    // even when the requester is the next eligible owner.
    if (head.owner !== peer && !(pending && access.successors.includes(peer))) wait();
    if (pending) {
      const result = ["dispatch", "lead", "worker"].includes(pending.kind)
        ? await this.host.recoverAssignment?.(pending.key) ?? wait()
        : { receipt: await this.host.receipt(pending.key) ?? wait() };
      record = this.confirm(record, pending, result);
    }
    for (const op of record.operations) if (op.phase === "prepared") op.phase = "unsent";
    for (const effect of record.effects) {
      if (!effect.receipt) effect.receipt = await this.host.receipt(effect.key) ?? wait();
    }
    for (const item of [...record.claims, ...record.reservations]) {
      if (!await this.host.verifyHold({ ...item })) wait();
    }
    for (const attempt of record.attempts) {
      if (["completed", "canceled", "isolated", "retired"].includes(attempt.state)) continue;
      const observed = assignment.safeParse(await this.host.observe({ ...attempt }));
      if (!observed.success || observed.data.taskId !== attempt.taskId || observed.data.meshTaskId !== attempt.meshTaskId ||
          observed.data.peerId !== attempt.peerId || observed.data.executionId !== attempt.executionId ||
          observed.data.seq < attempt.seq) wait();
      attempt.state = observed.data.state;
      attempt.seq = observed.data.seq;
    }
    permit(this.host, peer, head.runId);
    record.reconciledEpoch = head.epoch;
    return this.publish(state, record, peer);
  }

  private async publish(state: Snapshot, record: RunRecord, peer = state.head.owner) {
    const { head, pending } = state;
    const digest = await persist(this.host, peer, record);
    const next = { ...head, digest, revision: head.revision + 1 };
    if (!(pending ? await this.authority.acknowledge(pending, next) : await this.authority.advance(head, next))) wait();
    return next;
  }

  async prepare(peer: string, input: Operation, reviewed?: Head) {
    const op = operation.parse(input);
    const { state, record } = await this.load(peer);
    const { head } = state;
    if (head.owner !== peer || state.pending || (record.reconciledEpoch ?? 1) !== head.epoch ||
        (reviewed && !isDeepStrictEqual(head, reviewed)) ||
        ((op.kind === "worker" || op.kind === "lead") && (!reviewed || !op.payloadDigest)) ||
        record.operations.some(o => o.key === op.key) || record.notifications.includes(op.key) ||
        record.effects.some(e => e.key === op.key || !e.receipt) ||
        !await this.host.authorize(peer, { ...op })) wait();
    const previous = record.attempts.findLast(a => a.taskId === op.taskId);
    if (op.kind === "dispatch" && previous) wait();
    if (op.kind === "worker" && (!previous?.checkpointDigest || op.payloadDigest !== previous.checkpointDigest ||
        !["isolated", "retired"].includes(previous.state)))
      throw new MeshError("FORBIDDEN", "Waiting for stop confirmation.", 403);
    if (["dispatch", "worker"].includes(op.kind) && record.operations.some(o => o.taskId === op.taskId &&
        o.kind === op.kind && o.prior === previous?.meshTaskId && o.phase !== "unsent")) wait();
    const intent = history.parse({ ...op, ...(previous && { prior: previous.meshTaskId }),
      epoch: head.epoch, revision: head.revision + 1, phase: "prepared" });
    record.operations.push(intent);
    return { head: await this.publish(state, record), intent };
  }

  async execute(peer: string, input: Operation, act: () => Promise<Result>, reviewed?: Head) {
    const op = operation.parse(input);
    const { head, intent } = await this.prepare(peer, op, reviewed);
    if (!await this.host.authorize(peer, { ...op })) wait();
    const { state, record } = await this.load(peer);
    if (!isDeepStrictEqual(state.head, head)) wait();
    const decision = await receiveDecision({ peerId: peer, receiver: op.receiver, runId: head.runId },
      { ...head, decision: hash(intent) }, this.authority);
    if (!decision.accepted) wait();
    const result = await act();
    const next = this.confirm(record, op, result);
    next.reconciledEpoch = head.epoch;
    await this.publish({ ...state, pending: decision.receipt }, next);
    return result.receipt;
  }

  private confirm(prior: RunRecord, op: Operation, result: Result) {
    const record = result.record ? parseRecord(result.record) : structuredClone(prior);
    // Outcomes may extend the reviewed record but cannot drop obligations or
    // change the approved plan. Only a reviewed handoff can replace a lead.
    const plan = { ...prior.plan };
    if (op.kind === "lead") {
      const digest = createHash("sha256").update(plan.lead + ":" + record.plan.lead).digest("hex");
      if (op.payloadDigest !== digest || plan.lead === record.plan.lead) wait();
      plan.lead = record.plan.lead;
    }
    if (!isDeepStrictEqual(plan, record.plan)) wait();
    for (const field of ["attempts","claims","reservations","evidence","decisions","effects","notifications","questions"] as const)
      if (!isDeepStrictEqual(record[field].slice(0, prior[field].length), prior[field])) wait();
    const added = record.attempts.slice(prior.attempts.length);
    if (op.kind === "worker" || op.kind === "dispatch") {
      if (added.length !== 1 || added[0]?.peerId !== op.receiver || added[0].taskId !== op.taskId) wait();
    } else if (added.length) wait();
    record.operations = prior.operations;
    const intent = record.operations.find(x => x.key === op.key && x.phase === "prepared") ?? wait();
    intent.phase = "confirmed";
    intent.receipt = ref.parse(result.receipt);
    if (op.kind === "notify" && !record.notifications.includes(op.key)) record.notifications.push(op.key);
    return record;
  }
}
