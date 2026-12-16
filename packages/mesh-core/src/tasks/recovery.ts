import { reportWork, transfer, workClaim, type CoordinationPolicy } from "../delivery/coordination.js";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AgentMeshClient } from "../client/discovery.js";
import { MeshError } from "../client/errors.js";
import { assignmentSchema, teamId } from "./runs.js";
import { captureCheckpoint, restoreCheckpoint, verifyCheckpoint, type Checkpoint } from "./checkpoint.js";
import type { TaskHost } from "./coordinator.js";
import type { MeshTaskRecord, MeshTaskStore } from "./store.js";

const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const checkpointInfo = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/), base: oid, tree: oid,
  repositoryId: teamId, availability: z.enum(["local","portable"]),
});
const destination = z.strictObject({ peerId: teamId, projectId: teamId, provider: teamId });
export type CheckpointInfo = z.infer<typeof checkpointInfo>;
export type Destination = z.infer<typeof destination>;
export interface RecoveryGrant {
  projectId: string;
  peerId: string;
  repositoryId: string;
  mode: "local" | "portable";
}
interface Config {
  scheduledCapacity?: number;
  coordination?: CoordinationPolicy | undefined;
  client: AgentMeshClient;
  store: MeshTaskStore;
  host: TaskHost;
  recovery?: readonly RecoveryGrant[];
  allowedProjectIds: readonly string[];
  serviceName: string;
}

function block(message = "Check checkpoint permissions, project mapping and the current attempt."): never {
  throw new MeshError("FORBIDDEN", message, 403);
}

async function persist(store: MeshTaskStore, checkpoint: Checkpoint) {
  const path = join(store.directory, checkpoint.digest + ".checkpoint");
  const tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(checkpoint), { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

async function load(store: MeshTaskStore, digest: string) {
  const id = checkpointInfo.shape.digest.parse(digest);
  const snapshot = verifyCheckpoint(JSON.parse(await readFile(join(store.directory, id + ".checkpoint"), "utf8")));
  if (snapshot.digest !== id) block();
  return snapshot;
}

type Review = { taskId: string; seq: number; revision: number; digest: string; target: Destination; expires: number };

export class Recovery {
  // Losing a pending human confirmation is safe. Persist the claim before any execution.
  private reviews = new Map<string, Review>();
  constructor(private readonly config: Config, private readonly local: () => string) {}

  private grant(peerId: string, projectId: string) {
    const grants = this.config.recovery?.filter(g => g.peerId === peerId && g.projectId === projectId);
    return grants?.length === 1 ? grants[0]! : block();
  }

  private source(id: string) {
    const { store } = this.config;
    const row = store.get(id);
    if (!row?.assignment || row.direction !== "outbound" || row.protocol !== "mcp" || row.callerPeerId !== this.local() ||
        !row.remoteAgentId || row.retired) block();
    const run = store.runs.list(row.callerPeerId).find(r => r.id === row.assignment!.runId);
    const task = run?.tasks.find(t => t.id === row.assignment!.taskId);
    if (!run || run.lead !== row.callerAgentId || !task) block();
    return { row, run, task, grant: this.grant(row.calleePeerId, row.projectId) };
  }

  async checkpoint(id: string) {
    const { row, grant } = this.source(id);
    if (row.state === "completed" || row.state === "canceled") block();
    const response = await this.config.client.callMcp(row.calleePeerId, row.calleeServiceName, "mesh_checkpoint", {
      meshTaskId: id, repositoryId: grant.repositoryId, portable: grant.mode === "portable",
    });
    const info = checkpointInfo.parse(response);
    if (response.meshTaskId !== id || response.calleePeerId !== row.calleePeerId || info.repositoryId !== grant.repositoryId) block();
    if (info.availability === "portable") {
      const copy = verifyCheckpoint(response.snapshot);
      if (grant.mode !== "portable" || copy.digest !== info.digest || copy.base !== info.base || copy.tree !== info.tree) block();
      await persist(this.config.store, copy);
    }
    this.local();
    await this.config.store.put({ ...row, checkpoint: info });
    return info;
  }

  prepare(id: string, input: Destination) {
    const { run, row, grant } = this.source(id);
    const target = destination.parse(input);
    if (row.state !== "failed" || !row.checkpoint) block("Waiting for stop confirmation and a verified checkpoint.");
    const same = target.peerId === row.calleePeerId && target.projectId === row.projectId;
    const next = this.grant(target.peerId, target.projectId);
    if (row.checkpoint.repositoryId !== grant.repositoryId || next.repositoryId !== grant.repositoryId || (!same && (row.checkpoint.availability !== "portable" ||
        next.mode !== "portable" || grant.mode !== "portable"))) block();
    const confirmation = randomUUID();
    for (const [key, review] of this.reviews) {
      if (review.taskId === id || review.expires < Date.now()) this.reviews.delete(key);
    }
    this.reviews.set(confirmation, { taskId: id, target, seq: row.lastSeq, digest: row.checkpoint.digest,
      revision: run.revision, expires: Date.now() + 300_000 });
    return { ...row.checkpoint, confirmation };
  }

  review(confirmation: string) {
    return this.reviews.get(confirmation) ?? block("Review checkpoint and destination again.");
  }

  async claim(confirmation: string, effectsResolved: boolean) {
    const review = this.review(confirmation);
    if (effectsResolved !== true) block("Reconcile external effects before continuing.");
    this.reviews.delete(confirmation);
    const { taskId, target, digest } = review;
    const { run, row, grant, task } = this.source(taskId);
    if (!row.checkpoint || row.checkpoint.repositoryId !== grant.repositoryId || row.checkpoint.digest !== digest || row.lastSeq !== review.seq ||
        review.revision !== run.revision || row.state !== "failed" || review.expires < Date.now()) block();
    const policy = this.config.coordination;
    if (row.workAuthority !== policy?.authority || (policy && !policy.projects.some(p =>
        p.peerId === target.peerId && p.projectId === target.projectId && p.repositoryId === grant.repositoryId))) block();
    const destinationGrant = this.grant(target.peerId, target.projectId);
    if (destinationGrant.repositoryId !== grant.repositoryId || (row.checkpoint.availability === "portable" &&
        (grant.mode !== "portable" || destinationGrant.mode !== "portable"))) block();
    const { client, store } = this.config;
    const snapshot = row.checkpoint.availability === "portable" ? await load(store, digest) : undefined;
    const meshTaskId = randomUUID();
    const check = await client.callMcp(target.peerId, row.calleeServiceName, "mesh_check_team", {
      meshTaskId, projectId: target.projectId, provider: target.provider, assignment: row.assignment,
      repositoryId: grant.repositoryId, portable: !!snapshot,
    });
    if (check.version !== 1 || check.calleePeerId !== target.peerId || check.authority !== this.config.coordination?.authority) block();
    const isolated = !this.config.coordination && snapshot && target.peerId !== row.calleePeerId &&
      await this.config.host.verifyIsolation?.({ peerId: row.calleePeerId, meshTaskId: taskId,
        runId: run.id, taskId: task.id, challenge: meshTaskId });
    if (!isolated) {
      const receipt = await client.callMcp(row.calleePeerId, row.calleeServiceName, "mesh_retire", {
        meshTaskId: taskId, repositoryId: grant.repositoryId, digest,
        transfer: { replacement: meshTaskId, destination: target.peerId, projectId: target.projectId, digest },
      });
      if (receipt.meshTaskId !== taskId || receipt.calleePeerId !== row.calleePeerId || receipt.retired !== true ||
          receipt.digest !== digest) block("Waiting for stop confirmation.");
    }
    if (this.source(taskId).run.revision !== review.revision || review.expires < Date.now()) block();
    const now = new Date().toISOString();
    const next: MeshTaskRecord = {
      ...(policy && { workAuthority: policy.authority }), meshTaskId, callerPeerId: row.callerPeerId, callerAgentId: run.lead, callerServiceName: this.config.serviceName,
      direction: "outbound", protocol: "mcp", calleePeerId: target.peerId, calleeServiceName: row.calleeServiceName,
      projectId: target.projectId, assignment: row.assignment!, lastSeq: 0, state: "submitted", createdAt: now, updatedAt: now,
      ...(run.workspaceId ? { localWorkspaceId: run.workspaceId } : {}),
    };
    await store.replaceAttempt(row, next);
    this.local();
    const result = await client.callMcp(target.peerId, row.calleeServiceName, "mesh_restore", {
      meshTaskId, authority: policy?.authority, prior: taskId, projectId: target.projectId, repositoryId: grant.repositoryId,
      provider: target.provider, assignment: next.assignment, callerServiceName: this.config.serviceName,
      digest, snapshot, title: task.title, criteria: task.criteria ?? [], progress: row.progress,
    }).catch(async error => {
      if (error instanceof MeshError && error.code === "SPAWN_REJECTED")
        await store.put({ ...next, state: "failed", updatedAt: new Date().toISOString() });
      throw error;
    });
    if (result.meshTaskId !== meshTaskId || result.calleePeerId !== target.peerId) block();
    return { meshTaskId, result };
  }

  async serve(peerId: string, id: string, projectId: string, name: string,
      args: Record<string, unknown>, row: MeshTaskRecord | undefined) {
    const { host, store } = this.config;
    const calleePeerId = this.local();
    const grant = this.grant(peerId, projectId);
    if (grant.repositoryId !== args.repositoryId || !this.config.allowedProjectIds.includes(projectId)) block();
    if (name === "mesh_check_team") {
      if (args.portable && grant.mode !== "portable") block();
      if (this.config.coordination && !this.config.coordination.projects.some(p =>
          p.peerId === calleePeerId && p.projectId === projectId && p.repositoryId === grant.repositoryId)) block();
      return { version: 1, calleePeerId, authority: this.config.coordination?.authority };
    }
    if (name === "mesh_restore") {
      const assignment = assignmentSchema.parse(args.assignment);
      const digest = checkpointInfo.shape.digest.parse(args.digest);
      const prior = store.get(teamId.parse(args.prior));
      const provider = teamId.parse(args.provider);
      if (row || !await host.acceptsProvider?.(provider)) block();
      if (!args.snapshot && (!prior?.retired || prior.direction !== "inbound" || prior.callerPeerId !== peerId ||
          prior.projectId !== projectId || prior.checkpoint?.digest !== digest || prior.checkpoint.repositoryId !== grant.repositoryId)) block();
      if (args.snapshot && grant.mode !== "portable") block();
      const snapshot = args.snapshot ? verifyCheckpoint(args.snapshot) : await load(store, digest);
      if (snapshot.digest !== digest) block();
      const title = z.string().min(1).max(120).parse(args.title);
      const criteria = z.array(z.string().max(120)).max(32).parse(args.criteria);
      const now = new Date().toISOString();
      const next: MeshTaskRecord = {
        meshTaskId: id, projectId, assignment, requestedProvider: provider, spawnClaimed: true, state: "submitted", direction: "inbound", protocol: "mcp",
        calleePeerId, callerPeerId: peerId, calleeServiceName: this.config.serviceName,
        callerServiceName: teamId.parse(args.callerServiceName), createdAt: now, updatedAt: now, lastSeq: 0,
      };
      const policy = this.config.coordination;
      if (args.authority !== policy?.authority) block();
      if (policy) {
        if (!policy.projects.some(p => p.peerId === calleePeerId && p.projectId === projectId && p.repositoryId === grant.repositoryId)) block();
        const admitted = await store.admission.reserve({ meshTaskId: id, runId: assignment.runId,
          taskId: assignment.taskId, peerId: calleePeerId, provider, projectId, baseCommit: snapshot.base },
          () => ({ capacity: this.config.scheduledCapacity ?? 1 }));
        if (!admitted) block();
        const request = { replacement: id, destination: calleePeerId, projectId, digest,
          prior: args.prior, caller: peerId, assignment, base: snapshot.base };
        const result = await (policy.authority === calleePeerId
          ? store.registry.replace(policy, calleePeerId, request)
          : this.config.client.callMcp(policy.authority, "paseo", "mesh_replace_work", { transfer: request }))
          .catch(async error => {
            await store.admission.settle(id, () => ({ terminal: true }));
            throw error;
          });
        const claim = workClaim.parse(result.claim);
        if (claim.base !== snapshot.base || !isDeepStrictEqual(claim.assignment, assignment) ||
            claim.worker !== calleePeerId || claim.projectId !== projectId || claim.repositoryId !== grant.repositoryId ||
            claim.caller !== peerId || claim.attempt !== id || result.state !== "active" || claim.authority !== policy.authority ||
            !policy.projects.some(p => p.peerId === calleePeerId && p.projectId === projectId && p.repositoryId === claim.repositoryId)) block();
        next.work = claim;
        next.workVersion = z.uuid().parse(result.version);
      }
      await store.put(next);
      this.local();
      const work = await host.createWorkspace({ projectId, action: "branch-off", baseBranch: snapshot.base });
      if (work.projectId !== projectId || !work.cwd) block();
      await restoreCheckpoint(work.cwd, snapshot);
      this.local();
      const prompt = JSON.stringify({ objective: title, criteria, restoredTree: snapshot.tree,
        instruction: "Continue from the verified worktree. Recheck the result and do not repeat prior external actions." });
      const agent = await host.spawnAgent({ workspaceId: work.workspaceId, title, prompt, idempotencyKey: id })
        .catch(async error => {
          if (policy && next.work && next.workVersion && error instanceof MeshError && error.code === "SPAWN_REJECTED") {
            // The restored files still require review even though no agent started.
            await store.put({ ...next, state: "failed", localWorkspaceId: work.workspaceId });
            await store.admission.settle(id, () => ({ terminal: true }));
            await reportWork(policy, store.registry, this.config.client, next.work,
              { attempt: id, version: next.workVersion, state: "stopped" });
          }
          throw error;
        });
      if (agent.workspaceId !== work.workspaceId) block();
      next.localAgentId = teamId.parse(agent.agentId);
      next.localWorkspaceId = teamId.parse(work.workspaceId);
      if (agent.provider) next.confirmedProvider = teamId.parse(agent.provider);
      next.state = "working";
      next.lastSeq = 1;
      await store.put(next);
      return next;
    }
    if (!row?.assignment || !row.localAgentId || !row.localWorkspaceId || row.protocol !== "mcp") block();
    const agent = await host.getAgentStatus(row.localAgentId);
    if (name === "mesh_retire") {
      if (agent.state !== "closed" || row.state !== "failed" || row.checkpoint?.repositoryId !== grant.repositoryId || args.digest !== row.checkpoint.digest)
        block("Waiting for stop confirmation.");
      if (row.work || this.config.coordination) {
        const policy = this.config.coordination;
        const target = transfer.parse(args.transfer);
        if (!row.work || !policy || !row.workVersion || row.work.authority !== policy.authority ||
            target.digest !== args.digest || row.work.repositoryId !== grant.repositoryId) block();
        await reportWork(policy, store.registry, this.config.client, row.work, {
          attempt: id, version: row.workVersion, state: "stopped", transfer: target,
        });
      }
      await store.put({ ...row, retired: true });
      return { meshTaskId: id, calleePeerId, digest: row.checkpoint.digest, retired: true };
    }
    if (row.retired || (agent.state !== "closed" && agent.state !== "idle")) block("Wait for a safe checkpoint.");
    const workspace = (await host.listWorkspaces({ projectId })).find(w =>
      w.projectId === projectId && w.workspaceId === row.localWorkspaceId);
    if (!workspace?.cwd) block();
    const copy = await captureCheckpoint(workspace.cwd);
    if (row.work && (copy.base !== row.work.base || (row.work.writes.length &&
        copy.files.some(file => !row.work!.writes.some(path => file.path === path || file.path.startsWith(path + "/"))))))
      block("Review changes outside the approved checkpoint scope.");
    const portable = grant.mode === "portable" && args.portable === true;
    const info = checkpointInfo.parse({ ...copy, repositoryId: grant.repositoryId, availability: portable ? "portable" : "local" });
    await persist(store, copy);
    this.local();
    await store.put({ ...row, checkpoint: info });
    return { ...info, meshTaskId: id, calleePeerId, ...(portable ? { snapshot: copy } : {}) };
  }
}
