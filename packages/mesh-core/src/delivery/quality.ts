import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MeshError } from "../client/errors.js";

const id = z.string().regex(/^[a-zA-Z0-9_][\w.-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const label = z.string().trim().min(1).max(128);
const dimensions = z.record(id, label);
const identity = z.strictObject({
  peerId: id, principalId: id, provider: label.optional(), model: label.optional(),
});
const producerSchema = identity.extend({ readOnly: z.boolean().optional(), isolated: z.boolean().optional() });
const artifactKind = z.enum(["report", "screenshot", "build", "security"]);
const artifact = z.strictObject({ id, kind: artifactKind, size: z.int().positive().max(5_000_000), digest });
const cell = z.strictObject({
  id, required: z.boolean(), kind: z.enum(["test", "review", "manual", "security"]),
  artifactTypes: z.array(artifactKind).min(1).max(4).optional(),
  differentProvider: z.boolean().optional(), differentModel: z.boolean().optional(), isolated: z.boolean().optional(),
  taskId: id, attemptId: id, checkId: id, peerId: id, environment: dimensions,
});
function unique(rows: { id: string }[]) {
  return new Set(rows.map(r => r.id)).size === rows.length;
}
const repair = z.strictObject({
  taskId: id, projectId: id, count: z.int().positive().max(32), expiresAt: z.int().positive(),
  paths: z.array(z.string().max(512).regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
    .refine(path => !path.split("/").some(part => [".", "..", ".git"].includes(part.toLowerCase())))).min(1).max(64),
  timeoutMs: z.int().positive(), maxCostUnits: z.int().positive(),
});
const claim = z.strictObject({
  candidateDigest: digest, executionId: id, claimId: z.uuid(), state: z.enum(["unknown", "accepted"]),
  repairTaskId: id.optional(),
});
const candidateSchema = z.strictObject({
  runId: id, planRevision: z.int().nonnegative(), stage: z.enum(["component", "integration"]),
  repair: repair.optional(),
  orderedTaskIds: z.array(id).min(1).max(512), dependencies: dimensions,
  repositories: z.array(z.strictObject({ projectId: id, base: commit, head: commit })).min(1).max(128),
  contributors: z.array(identity).min(1).max(256),
  criteria: z.array(z.strictObject({
    id, title: label.optional(), cells: z.array(cell).min(1).max(256).refine(rows => unique(rows) && rows.some(c => c.required)),
  })).min(1).max(256).refine(unique),
});
const finding = z.strictObject({
  id, severity: z.enum(["low", "medium", "high", "critical"]), blocking: z.boolean(),
  location: label, behavior: label, reproduction: label,
});
const disposition = z.strictObject({ id, decision: z.enum(["resolved", "dismissed"]), evidence: label });
const resultSchema = z.strictObject({
  version: z.literal(1), runId: id, taskId: id, attemptId: id, criterionId: id, checkId: id, cellId: id,
  candidateDigest: digest, sequence: z.int().positive(), executionId: id, environment: dimensions,
  outcome: z.enum(["claimed", "running", "passed", "failed", "blocked"]),
  findings: z.array(finding).max(100).refine(unique).optional(),
  dispositions: z.array(disposition).max(100).refine(unique).optional(),
  triage: z.strictObject({ executionId: id, reason: label }).optional(),
  reason: label.optional(), reproducible: z.boolean().optional(),
  artifacts: z.array(artifact).max(8).refine(unique).optional(),
  expiresAt: z.int().positive().optional(),
  startedAt: z.int().nonnegative(), finishedAt: z.int().nonnegative().optional(),
}).refine(r => r.finishedAt === undefined ? r.outcome === "running" : r.finishedAt >= r.startedAt);

export type QualityCandidate = z.infer<typeof candidateSchema>;
export type QualityResult = z.infer<typeof resultSchema>;
export type QualityProducer = z.infer<typeof producerSchema>;

export interface QualityHost {
  /** Verify the approved plan, current policy and immutable input trees independently. */
  candidateApproved(candidate: QualityCandidate, digest: string): boolean;
  /** Enforce the grant in an isolated worktree and deduplicate by the durable claim. */
  dispatchRepair?(request: { runId: string; claimId: string; candidateDigest: string; failed: QualityResult;
    grant: z.infer<typeof repair> }): Promise<{ repairTaskId: string }>;
  /** Read only redacted, non-executable evidence after checking project and retention policy. */
  readArtifact?(peerId: string, result: QualityResult, artifactId: string): Uint8Array | undefined;
  /** Verify the whole receipt, including environment, any triage authorization and redaction. */
  verifyResult(peerId: string, result: QualityResult): QualityProducer | undefined;
}

const entrySchema = z.strictObject({
  candidate: candidateSchema, candidateDigest: digest, revision: z.int().positive(),
  repairs: z.array(claim),
  firstAssessment: z.strictObject({ at: z.int().positive(), passed: z.boolean() }).optional(),
  approvedAt: z.int().positive().optional(),
  results: z.array(z.strictObject({ result: resultSchema, producer: producerSchema })),
});
type Entry = z.infer<typeof entrySchema>;

function requireGate(valid: unknown): asserts valid {
  if (!valid) throw new MeshError("FORBIDDEN", "Check the approved candidate, evidence and current producer access.", 403);
}

function fingerprint(input: unknown) {
  const json = JSON.stringify(input, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash("sha256").update(json).digest("hex");
}

export class QualityGates {
  private writes = Promise.resolve();

  private constructor(private path: string, private host: QualityHost, private entries: Entry[]) {}

  static candidateDigest(input: QualityCandidate) {
    const candidate = candidateSchema.safeParse(input);
    return candidate.success ? fingerprint(candidate.data) : undefined;
  }

  static async open(dir: string, host: QualityHost) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "quality.json");
    const data = await readFile(path, "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const entries = z.array(entrySchema).safeParse(JSON.parse(data));
    requireGate(entries.success && entries.data.every(e => fingerprint(e.candidate) === e.candidateDigest));
    return new QualityGates(path, host, entries.data);
  }

  private update(runId: string, change: (entry: Entry | undefined) => Entry) {
    const operation = this.writes.then(async () => {
      const before = this.entries.findLast(e => e.candidate.runId === runId);
      const next = change(before);
      if (next === before) return this.decision(next);
      const decision = this.decision(next);
      const now = Date.now();
      if (!next.firstAssessment && (decision.ready || decision.criteria.some(r => r.status === "failed"))) {
        next.firstAssessment = { at: now, passed: decision.ready };
      }
      next.approvedAt = decision.ready ? now : undefined;
      const entries = next.candidateDigest === before?.candidateDigest
        ? this.entries.map(e => e === before ? next : e)
        : [...this.entries, next];
      const temp = this.path + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(entries), { flag: "wx", mode: 0o600 });
        await rename(temp, this.path);
      } finally {
        await rm(temp, { force: true });
      }
      this.entries = entries;
      return this.snapshot(runId)!;
    });
    this.writes = operation.then(() => {}, () => {});
    return operation;
  }

  begin(input: QualityCandidate) {
    const candidate = candidateSchema.parse(input);
    const candidateDigest = fingerprint(candidate);
    return this.update(candidate.runId, previous => {
      requireGate(this.host.candidateApproved(candidate, candidateDigest));
      if (previous?.candidateDigest === candidateDigest) return previous;
      requireGate(!this.entries.some(e => e.candidateDigest === candidateDigest));
      requireGate(!previous?.repairs.some(item => item.state === "unknown"));
      return { candidate, candidateDigest, repairs: previous?.repairs ?? [], firstAssessment: previous?.firstAssessment, revision: (previous?.revision ?? 0) + 1, results: [] };
    });
  }

  private verified(entry: Entry, policy: z.infer<typeof cell>, result: QualityResult) {
    if (entry.candidateDigest !== result.candidateDigest || entry.candidate.runId !== result.runId ||
        policy.taskId !== result.taskId || policy.checkId !== result.checkId ||
        policy.attemptId !== result.attemptId || policy.id !== result.cellId ||
        !Object.entries(policy.environment).every(([k, v]) => result.environment[k] === v)) return;
    if (result.expiresAt !== undefined && result.expiresAt <= Date.now()) return;
    if (policy.artifactTypes && result.outcome === "passed" && !result.artifacts?.length) return;
    for (const ref of result.artifacts ?? []) {
      if (!policy.artifactTypes?.includes(ref.kind)) return;
      const data = this.host.readArtifact?.(policy.peerId, result, ref.id);
      if (!data || data.byteLength !== ref.size || createHash("sha256").update(data).digest("hex") !== ref.digest) return;
    }
    const receipt = producerSchema.safeParse(this.host.verifyResult(policy.peerId, result));
    if (!receipt.success) return;
    const producer = receipt.data;
    if (producer.peerId !== policy.peerId || (policy.isolated && !producer.isolated)) return;
    if (policy.kind === "review" || policy.kind === "manual") {
      if (!producer.readOnly || entry.candidate.contributors.some(author =>
        author.peerId === producer.peerId && author.principalId === producer.principalId ||
        policy.differentModel && (!author.model || !producer.model || producer.model === author.model) ||
        policy.differentProvider && (!author.provider || !producer.provider || producer.provider === author.provider)
      )) return;
    }
    return producer;
  }

  record(peerId: string, input: QualityResult, expectedRevision?: number) {
    const result = resultSchema.parse(input);
    return this.update(result.runId, entry => {
      requireGate(entry && (expectedRevision === undefined || expectedRevision === entry.revision) &&
        entry.candidateDigest === result.candidateDigest &&
        this.host.candidateApproved(entry.candidate, entry.candidateDigest));
      const policy = entry.candidate.criteria.find(c => c.id === result.criterionId)?.cells.find(c => c.id === result.cellId);
      requireGate(policy && policy.peerId === peerId);
      const producer = this.verified(entry, policy, result);
      requireGate(producer);
      const latest = entry.results.findLast(({ result: prev }) =>
        prev.criterionId === result.criterionId && prev.cellId === result.cellId)?.result;
      if (latest && result.sequence <= latest.sequence) {
        requireGate(result.sequence < latest.sequence || fingerprint(latest) === fingerprint(result));
        return entry;
      }
      const history = entry.results.filter(({ result: prev }) => prev.criterionId === result.criterionId);
      const previous = history.findLast(({ result: prev }) => prev.cellId === result.cellId &&
        (prev.outcome === "failed" || prev.outcome === "passed"))?.result;
      if (previous?.outcome === "failed" && result.outcome === "passed") {
        requireGate(result.triage?.executionId === previous.executionId && result.executionId !== previous.executionId);
      }
      const existing = history.flatMap(r => r.result.findings ?? []);
      requireGate(unique([...existing, ...result.findings ?? []]));
      for (const disposition of result.dispositions ?? []) {
        requireGate((policy.kind === "manual" || policy.kind === "review") &&
          existing.some(item => item.id === disposition.id));
      }
      return { ...entry, revision: entry.revision + 1, results: [...entry.results, { producer, result }] };
    });
  }

  async repair(runId: string, candidateDigest: string, executionId: string) {
    const claimId = randomUUID();
    const state = await this.update(runId, entry => {
      const grant = entry?.candidate.repair;
      requireGate(entry && entry.candidateDigest === candidateDigest && grant &&
        this.host.candidateApproved(entry.candidate, candidateDigest));
      if (entry.repairs.some(c => c.candidateDigest === candidateDigest && c.executionId === executionId)) return entry;
      const cells = this.decision(entry).criteria.flatMap(row => row.cells);
      const failed = cells.find(c => c.result?.executionId === executionId);
      requireGate(failed?.status === "failed" && failed.result?.reproducible && failed.taskId === grant.taskId &&
        (failed.kind === "test" || failed.kind === "security") && this.host.dispatchRepair &&
        entry.candidate.repositories.some(r => r.projectId === grant.projectId) &&
        !entry.repairs.some(c => c.candidateDigest === candidateDigest || c.state === "unknown") &&
        grant.expiresAt > Date.now() && entry.repairs.length < grant.count);
      return { ...entry, revision: entry.revision + 1, repairs: [...entry.repairs, {
        candidateDigest, executionId, claimId, state: "unknown" as const,
      }] };
    });
    const charge = state.repairs.find(c => c.candidateDigest === candidateDigest && c.executionId === executionId)!;
    if (charge.claimId !== claimId) return charge;
    const active = this.entries.findLast(e => e.candidate.runId === runId)!;
    const failed = state.criteria.flatMap(row => row.cells).find(c => c.result?.executionId === executionId)?.result;
    const grant = active.candidate.repair!;
    if (!failed || active.revision !== state.revision || grant.expiresAt <= Date.now() ||
        !this.host.candidateApproved(active.candidate, candidateDigest)) return charge;
    let repairTaskId: string;
    try {
      const receipt = await this.host.dispatchRepair!({ runId, claimId, candidateDigest, failed, grant: structuredClone(grant) });
      repairTaskId = id.parse(receipt.repairTaskId);
    } catch {
      // Dispatch may have succeeded. Never replay the effect to learn its outcome.
      return charge;
    }
    const accepted = { ...charge, repairTaskId, state: "accepted" as const };
    await this.update(runId, entry => {
      requireGate(entry?.candidateDigest === candidateDigest);
      return { ...entry, revision: entry.revision + 1, repairs: entry.repairs.map(c => c.claimId === claimId ? accepted : c) };
    });
    return accepted;
  }

  snapshot(runId: string) {
    const entry = this.entries.findLast(e => e.candidate.runId === runId);
    return entry && this.decision(entry);
  }

  private decision(entry: Entry) {
    const runId = entry.candidate.runId;
    const { candidate, candidateDigest, revision } = entry;
    const current = this.host.candidateApproved(candidate, candidateDigest);
    // Do not expose earlier producers, receipts or artifacts on a new candidate.
    const superseded = new Set<string>();
    for (const prior of this.entries) {
      if (prior.candidate.runId === runId && prior.candidateDigest !== candidateDigest)
        for (const { result } of prior.results) superseded.add(result.criterionId);
    }
    const criteria = candidate.criteria.map(row => {
      const history = entry.results.filter(({ result }) => result.criterionId === row.id);
      const open = new Map<string, z.infer<typeof finding>>();
      for (const { result, producer } of history) {
        for (const item of result.findings ?? []) if (item.blocking) open.set(item.id, item);
        if (!current || !result.dispositions?.length) continue;
        const policy = row.cells.find(item => item.id === result.cellId);
        const verified = policy && this.verified(entry, policy, result);
        if (verified && fingerprint(verified) === fingerprint(producer)) {
          for (const item of result.dispositions) open.delete(item.id);
        }
      }
      const cells = row.cells.map(item => {
        const record = entry.results.findLast(({ result: r }) => r.criterionId === row.id && r.cellId === item.id);
        const producer = current && record && this.verified(entry, item, record.result);
        if (!current || (record && (!producer || fingerprint(producer) !== fingerprint(record.producer)))) {
          return { ...item, status: "stale" as const, result: undefined, producer: undefined };
        }
        return { ...item, status: record?.result.outcome ?? "untested" as const, ...record };
      });
      const required = cells.filter(c => c.required);
      const status = !current ? "stale" : open.size || required.some(c => c.status === "failed") ? "failed"
        : required.find(c => c.status !== "passed")?.status ?? "passed";
      const invalidated = status === "stale" || (status === "untested" && superseded.has(row.id));
      return { id: row.id, title: row.title, status, invalidated, cells, openFindings: current ? [...open.values()] : [] };
    });
    const ready = criteria.every(c => c.status === "passed") && !entry.repairs.some(c => c.state === "unknown");
    return structuredClone({ runId, revision, candidateDigest, stage: candidate.stage, criteria, ready,
      repairs: entry.repairs, firstAssessment: entry.firstAssessment, approvedAt: ready ? entry.approvedAt : undefined,
      repositories: candidate.repositories, orderedTaskIds: candidate.orderedTaskIds,
    });
  }
}
