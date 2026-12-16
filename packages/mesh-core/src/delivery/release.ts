import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import type { HostRuntimeAdapter } from "../adapter/host-runtime.js";
import { MeshError } from "../client/errors.js";

const id = z.string().regex(/^[\w-][\w.-]{0,255}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const change = z.strictObject({
  taskId: id, projectId: id, base: sha, head: sha, requires: z.array(id).max(200),
  paths: z.array(z.string().min(1).max(1024)).max(1000),
  current: z.literal(true), verified: z.literal(true), exportAllowed: z.literal(true),
});
function deny(message: string): never {
  throw new MeshError("FORBIDDEN", message, 403);
}

export interface IntegrationHost extends Pick<HostRuntimeAdapter, "listProjects"> {
  /** Re-check the caller's scope, active attempts and required component gates on every call. */
  approvedChanges(runId: string): Promise<unknown>;
}

async function git(cwd: string, args: string[], objects?: string) {
  // Do not run source checkout hooks, credential helpers or project-defined merge drivers.
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_AUTHOR_NAME: "Agent Mesh", GIT_AUTHOR_EMAIL: "agentmesh@localhost",
    GIT_COMMITTER_NAME: "Agent Mesh", GIT_COMMITTER_EMAIL: "agentmesh@localhost",
    ...(objects && { GIT_OBJECT_DIRECTORY: objects }),
  };
  try {
    return (await promisify(execFile)("git", args, { cwd, env, timeout: 30_000 })).stdout;
  } catch (error) {
    if (args[0] === "merge-tree" && (error as { code?: unknown }).code === 1) return "";
    throw new MeshError("UNREADY", "Cannot verify the integration inputs. Check Git and the authorized base commits.");
  }
}

export async function integrateChanges(host: IntegrationHost, runId: string) {
  const read = async () => z.array(change).min(1).max(200).safeParse(await host.approvedChanges(id.parse(runId)));
  const changes = await read();
  if (!changes.success) deny("Require verified current outputs and export permission.");
  const remaining = new Map(changes.data.map(task => [task.taskId, task]));
  if (remaining.size !== changes.data.length) deny("Duplicate integration task.");
  const projects = await host.listProjects();
  const repositories = new Map<string, { projectId: string; base: string; head: string }>();
  const orderedTaskIds: string[] = [];
  // Fresh Git metadata with a private index and the project's immutable objects.
  // merge-tree leaves both the original and integration worktrees unmodified.
  const dir = await mkdtemp(join(tmpdir(), "mesh-integrate-"));
  try {
    await git(dir, ["init", "--quiet", "--template="]);
    while (remaining.size) {
      const taskId = [...remaining.keys()].sort().find(key =>
        remaining.get(key)!.requires.every(req => orderedTaskIds.includes(req)));
      if (!taskId) deny("Missing integration prerequisite or dependency cycle.");
      const task = remaining.get(taskId)!;
      const { projectId, base, head } = task;
      const project = projects.find(p => p.projectId === projectId);
      if (!project || !isAbsolute(project.rootPath)) deny("Check project mapping.");
      const repo = repositories.get(projectId) ?? { projectId, base, head: base };
      if (base !== repo.base) deny("Integration bases differ.");
      const objects = (await git(project.rootPath, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trimEnd();
      if (!isAbsolute(objects)) deny("Check project mapping.");
      await git(dir, ["merge-base", "--is-ancestor", base, head], objects);
      const files = await git(dir, ["diff", "--no-renames", "--name-only", "-z", base, head], objects);
      if (files.split("\0").some(path => path && !task.paths.some(scope => path === scope || path.startsWith(scope + "/")))) deny("Undeclared write in task " + taskId);
      const tree = (await git(dir, ["merge-tree", "--write-tree", repo.head, head], objects)).trim();
      if (!tree) deny("Integration conflict between tasks " + [...orderedTaskIds, taskId].join(", ").slice(-400));
      repo.head = sha.parse((await git(dir, ["commit-tree", sha.parse(tree), "-p", repo.head,
        "-p", head, "-m", "Integrate " + taskId], objects)).trim());
      repositories.set(projectId, repo);
      orderedTaskIds.push(taskId);
      remaining.delete(taskId);
    }
    const current = await read();
    if (!current.success || !isDeepStrictEqual(current.data, changes.data))
      deny("The target or approved changes changed during integration. Review the current revision.");
    return { repositories: [...repositories.values()], orderedTaskIds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const gateSchema = z.object({
  runId: id, candidateDigest: digest, revision: z.int().nonnegative(), stage: z.enum(["integration", "component"]),
  repositories: z.array(z.object({ projectId: id, base: sha, head: sha })).min(1).max(128),
  orderedTaskIds: z.array(id).max(200), ready: z.boolean(),
  criteria: z.array(z.object({
    id, status: id, cells: z.array(z.object({ id, status: id })).min(1),
  })).min(1),
});
export type ReleaseGate = z.infer<typeof gateSchema>;

/** Pure preview for hosts without write grants. The evidence references remain local, never bearer URLs. */
export function releaseDraft(input: ReleaseGate, projectId: string) {
  const gate = gateSchema.parse(input);
  const repo = gate.repositories.find(r => r.projectId === projectId);
  if (!repo) deny("Unknown integration project.");
  const ready = gate.stage === "integration" && gate.ready && gate.criteria.every(c => c.status === "passed");
  const body = [
    "Candidate " + gate.candidateDigest, "Base " + repo.base, "Head " + repo.head,
    "Integration order • " + gate.orderedTaskIds.join(" → "),
    "Evidence • " + gate.runId + " @ " + gate.revision,
    ...gate.criteria.map(c => "- " + c.id + " (" + c.status + ") " +
      c.cells.map(cell => cell.id + " · " + cell.status).join(", ")),
    ready ? "Integration checks passed." : "Integration evidence incomplete. Delivery blocked.",
    "Verify release order, migration risk and rollback compatibility before promotion.",
  ].join("\n");
  return { ...repo, title: "Integrate " + gate.runId, branch: "mesh/" + gate.candidateDigest.slice(0, 16),
    body, candidateDigest: gate.candidateDigest, ready };
}

const kind = z.enum(["push", "pr", "merge", "deploy", "rollback"]);
const actionSchema = z.strictObject({
  id, kind, projectId: id, base: sha, head: sha, target: id,
  peerId: id, service: z.string().max(253).regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/),
  method: z.enum(["POST", "PUT", "PATCH"]), path: z.string().max(1024).regex(/^\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/),
  after: z.array(id).max(200), environment: id.optional(), artifactDigest: digest.optional(),
  windowMs: z.int().positive().optional(),
}).refine(a => {
  const target = a.kind === "deploy" || a.kind === "rollback";
  return target === Boolean(a.environment) && target === Boolean(a.artifactDigest) && target === Boolean(a.windowMs);
});
type Action = z.infer<typeof actionSchema>;
const planSchema = z.strictObject({
  runId: id, candidateDigest: digest, policyRevision: z.int().nonnegative(), expiresAt: z.int().positive(),
  actions: z.array(actionSchema).min(1).max(200),
}).refine(plan => {
  const seen = new Map<string, Action>();
  for (const action of plan.actions) {
    if (seen.has(action.id) || !action.after.every(key => seen.has(key))) return false;
    const prior = { push: "", pr: "push", merge: "pr", deploy: "merge", rollback: "deploy" }[action.kind];
    if (prior && !action.after.some(key => {
      const p = seen.get(key)!;
      return p.kind === prior && p.projectId === action.projectId &&
        (action.kind !== "rollback" || p.environment === action.environment);
    })) return false;
    seen.set(action.id, action);
  }
  return true;
});

const receiptSchema = z.strictObject({ operationId: digest, id, status: z.enum(["accepted", "rejected"]) });
const preflightSchema = z.strictObject({
  allowed: z.literal(true), protected: z.literal(true), enforcesRevision: z.literal(true),
  base: sha, head: sha, artifactDigest: digest.optional(),
  mergedTreeVerified: z.boolean().optional(), provenanceVerified: z.boolean().optional(), rollbackSafe: z.boolean().optional(),
});
const sample = z.object({
  operationId: digest, sequence: z.int().positive(), evidenceId: id, environment: id, artifactDigest: digest,
  since: z.int().positive(), observedAt: z.int().positive(), status: z.enum(["healthy", "regression", "unknown"]),
  symptom: z.enum(["latency", "unavailable", "errors", "other"]).optional(),
});
const reproduction = z.object({
  operationId: digest, readOnly: z.literal(true), isolated: z.literal(true),
  criterionId: id, evidenceId: id, correctiveRunId: id.optional(), confirmed: z.boolean(),
});
const recordSchema = z.strictObject({
  operationId: digest, runId: id, actionId: id, projectId: id, candidateDigest: digest, operatorId: id,
  kind, environment: id.optional(), actionDigest: digest, approvalDigest: digest, approvedAt: z.int().positive(),
  receipt: receiptSchema.optional(), observation: sample.optional(), reproduction: reproduction.optional(),
}).refine(r => !r.receipt || r.receipt.operationId === r.operationId);
type RecordEntry = z.infer<typeof recordSchema>;

export interface ReleaseIntent {
  operationId: string;
  operatorId: string;
  runId: string;
  candidateDigest: string;
  revision: number;
  policyRevision: number;
  expiresAt: number;
  action: Action;
  draft: ReturnType<typeof releaseDraft>;
}

/** Host methods must validate authenticated identity and resource policy. Never route arbitrary caller URLs. */
export interface ReleaseHost {
  releasePlan(operatorId: string, runId: string): Promise<unknown>;
  verifiedGate(runId: string): ReleaseGate | undefined;
  /** Resolve current upstream refs, protections and provenance independently of the reviewed plan. */
  preflight(intent: ReleaseIntent): Promise<unknown>;
  /** Enforce the exact revision, grant, destination and operation key at the broker. Redirects are forbidden. */
  execute(intent: ReleaseIntent): Promise<unknown>;
  lookup(operationId: string, operatorId: string): Promise<unknown>;
  /** Authoritative observations and read-only fixture execution, scoped to the deployment. */
  observe?(operationId: string, operatorId: string): Promise<unknown>;
  investigate?(operationId: string, operatorId: string, evidenceId: string): Promise<unknown>;
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function health(entry: RecordEntry, action: Action) {
  const observation = entry.observation;
  if (!observation || observation.operationId !== entry.operationId || observation.environment !== action.environment ||
      observation.artifactDigest !== action.artifactDigest) return "unknown";
  if (observation.status === "regression") return "regression";
  if (!action.windowMs || observation.since < entry.approvedAt || Date.now() - observation.observedAt > 60_000 ||
      observation.observedAt - observation.since < action.windowMs) return "unknown";
  return observation.status;
}

export class ReleaseCoordinator {
  private pending = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private constructor(private path: string, private broker: ReleaseHost | undefined, private history: RecordEntry[]) {}

  // A draft-only installation can observe unresolved effects, never execute them.
  private get host() { return this.broker ?? deny("An authorized delivery broker is required."); }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  pendingEffect(runId: string, projectId: string) {
    const row = this.history.find(r => r.runId === runId && r.projectId === projectId && !r.receipt);
    if (row) return { operationId: row.operationId, kind: row.kind, owner: row.operatorId, projectId };
  }

  static async open(dir: string, host?: ReleaseHost) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "releases.json");
    const text = await readFile(path, "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    return new ReleaseCoordinator(path, host, z.array(recordSchema).parse(JSON.parse(text)));
  }

  private serialize<T>(change: () => Promise<T>) {
    const result = this.pending.then(change);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private async save(entry: RecordEntry) {
    const rows = this.history.filter(r => r.operationId !== entry.operationId).concat(recordSchema.parse(entry));
    const temp = this.path + "." + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
      await rename(temp, this.path);
      this.history = rows;
      for (const listener of this.listeners) listener();
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async read(operatorId: string, runId: string) {
    const parsed = planSchema.safeParse(await this.host.releasePlan(id.parse(operatorId), id.parse(runId)));
    if (!parsed.success || parsed.data.runId !== runId) deny("Check the delivery plan and operator access.");
    const plan = parsed.data;
    const decision = gateSchema.safeParse(this.host.verifiedGate(runId));
    if (!decision.success || decision.data.runId !== runId || decision.data.candidateDigest !== plan.candidateDigest)
      deny("Check the current integration decision.");
    const gate = decision.data;
    const entries = this.history.filter(r => r.runId === runId);
    const actions = plan.actions.map(action => {
      const draft = releaseDraft(gate, action.projectId);
      const operationId = hash([runId, plan.candidateDigest, action.id]);
      const entry = entries.find(r => r.operationId === operationId);
      if (entry && entry.actionDigest !== hash(action)) deny("Action changed after approval. Reconcile the original plan.");
      const intent: ReleaseIntent = { operationId, operatorId, runId, candidateDigest: plan.candidateDigest,
        revision: gate.revision, policyRevision: plan.policyRevision, expiresAt: plan.expiresAt, action, draft };
      const blockedBy = action.after.filter(key => !entries.some(r => r.candidateDigest === plan.candidateDigest &&
        r.actionId === key && r.receipt?.status === "accepted"));
      if (action.kind === "deploy") {
        for (const prior of plan.actions.slice(0, plan.actions.indexOf(action))) {
          if (prior.kind !== "deploy" || (prior.projectId !== action.projectId && !action.after.includes(prior.id))) continue;
          const previous = entries.find(r => r.candidateDigest === plan.candidateDigest && r.actionId === prior.id);
          if (!previous || previous.receipt?.status !== "accepted" || health(previous, prior) !== "healthy") {
            if (!blockedBy.includes(prior.id)) blockedBy.push(prior.id);
          }
        }
      }
      if (!draft.ready || action.base !== draft.base || action.head !== draft.head) blockedBy.push("evidence");
      if (plan.expiresAt <= Date.now()) blockedBy.push("expired");
      if (entries.some(r => !r.receipt)) blockedBy.push("outcome unknown");
      return { intent, blockedBy, entry };
    });
    return { gate, actions };
  }

  async snapshot(operatorId: string, runId: string) {
    const { gate, actions } = await this.read(operatorId, runId);
    return { runId, candidateDigest: gate.candidateDigest, ready: gate.stage === "integration" && gate.ready,
      actions: actions.map(({ intent: { action }, entry, blockedBy }) => ({
        id: action.id, kind: action.kind, projectId: action.projectId, environment: action.environment,
        state: entry ? entry.receipt?.status ?? "unknown" : blockedBy.length ? "blocked" : "awaiting approval",
        receiptId: entry?.receipt?.id, blockedBy, observed: Boolean(entry?.observation),
        health: entry && action.environment ? health(entry, action) : undefined,
      })),
      incidents: actions.flatMap(({ entry }) => entry?.observation?.status === "regression" ? [{
        actionId: entry.actionId, projectId: entry.projectId, environment: entry.environment,
        symptom: entry.observation.symptom, since: entry.observation.since, observedAt: entry.observation.observedAt,
        deploymentEvidence: entry.observation.evidenceId, artifactDigest: entry.observation.artifactDigest,
        reproduction: entry.reproduction,
      }] : []),
    };
  }

  async preview(operatorId: string, runId: string, actionId: string) {
    const { actions } = await this.read(operatorId, runId);
    const selected = actions.find(a => a.intent.action.id === actionId);
    if (!selected || selected.entry || selected.blockedBy.length) deny("Check prerequisites and prior receipts.");
    const { intent } = selected;
    const { action } = intent;
    const check = preflightSchema.safeParse(await this.host.preflight(structuredClone(intent)));
    if (!check.success || check.data.base !== action.base || check.data.head !== action.head ||
        (action.artifactDigest && (!check.data.mergedTreeVerified || !check.data.provenanceVerified ||
          check.data.artifactDigest !== action.artifactDigest)) ||
        (action.kind === "rollback" && !check.data.rollbackSafe)) deny("Check destination, grant, protections and build provenance.");
    return { intent, digest: hash(intent) };
  }

  approve(operatorId: string, runId: string, actionId: string, approvalDigest: string) {
    return this.serialize(async () => {
      const { intent, digest } = await this.preview(operatorId, runId, actionId);
      if (digest !== approvalDigest || intent.expiresAt <= Date.now()) deny("Review the updated release.");
      const { action } = intent;
      const entry: RecordEntry = { operationId: intent.operationId, runId, actionId, operatorId, approvalDigest,
        candidateDigest: intent.candidateDigest, projectId: action.projectId, approvedAt: Date.now(),
        kind: action.kind, environment: action.environment, actionDigest: hash(action) };
      await this.save(entry);
      const response = await this.host.execute(intent).catch(() => undefined);
      return this.confirm(entry, response);
    });
  }

  reconcile(operatorId: string, runId: string, actionId: string) {
    return this.serialize(async () => {
      const { actions } = await this.read(operatorId, runId);
      const entry = actions.find(a => a.intent.action.id === actionId)?.entry;
      if (!entry) deny("Check the release and existing operation.");
      if (entry.receipt) return structuredClone(entry.receipt);
      return this.confirm(entry, await this.host.lookup(entry.operationId, operatorId).catch(() => undefined));
    });
  }

  observe(operatorId: string, runId: string, actionId: string) {
    return this.serialize(async () => {
      const { actions } = await this.read(operatorId, runId);
      const selected = actions.find(a => a.intent.action.id === actionId);
      const entry = selected?.entry;
      if (!selected || !entry?.environment || entry.receipt?.status !== "accepted" || !this.host.observe)
        deny("Check the deployment receipt and observation access.");
      const action = selected.intent.action;
      const result = sample.safeParse(await this.host.observe(entry.operationId, operatorId));
      if (!result.success || result.data.operationId !== entry.operationId || result.data.environment !== action.environment ||
          result.data.artifactDigest !== action.artifactDigest || result.data.observedAt > Date.now() ||
          result.data.since > result.data.observedAt || result.data.observedAt < entry.approvedAt) {
        deny("Check deployment identity and observation time.");
      }
      if (entry.observation && result.data.sequence <= entry.observation.sequence) return { health: health(entry, action) };
      const next = { ...entry, observation: result.data };
      await this.save(next);
      return { health: health(next, action) };
    });
  }

  investigate(operatorId: string, runId: string, actionId: string) {
    return this.serialize(async () => {
      const { gate, actions } = await this.read(operatorId, runId);
      const entry = actions.find(a => a.intent.action.id === actionId)?.entry;
      if (!entry || entry.observation?.status !== "regression" || !this.host.investigate)
        deny("Check incident evidence and read-only diagnostic access.");
      const result = reproduction.safeParse(await this.host.investigate(entry.operationId, operatorId, entry.observation.evidenceId));
      if (!result.success || result.data.operationId !== entry.operationId ||
          !gate.criteria.some(c => c.id === result.data.criterionId)) deny("Check isolated reproduction evidence.");
      await this.save({ ...entry, reproduction: result.data });
      return result.data;
    });
  }

  private async confirm(entry: RecordEntry, response: unknown) {
    const receipt = receiptSchema.safeParse(response);
    if (!receipt.success || receipt.data.operationId !== entry.operationId) return { status: "unknown" as const };
    await this.save({ ...entry, receipt: receipt.data });
    return receipt.data;
  }
}
