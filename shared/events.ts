import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const workspaceId = z.string().regex(/^[\w-][\w.-]{0,127}$/);
export const workspaceRpc = defineRpc({
  name: "mesh.workspace",
  input: z.strictObject({ projectId: workspaceId, preferred: workspaceId.optional() }),
  output: z.strictObject({ workspaceId: workspaceId.optional() }),
});

const task = z.object({
  meshTaskId: z.string(), peerId: z.string(), projectId: z.string(),
  assignmentRevision: z.int().positive().optional(),
  agentId: z.string().optional(), workspaceId: z.string().optional(),
  direction: z.enum(["inbound", "outbound"]), protocol: z.enum(["mcp", "a2a"]),
  state: z.enum(["submitted", "working", "input_required", "completed", "failed", "canceled"]),
  ownership: z.enum(["waiting","unconfirmed","drift"]).optional(), lastSummary: z.string().optional(), wakeupUnconfirmed: z.boolean().optional(),
  git: z.object({
    branch: z.string().optional(), headSha: z.string().optional(), dirty: z.boolean().optional(),
    diffStat: z.string().optional(),
  }).optional(),
  pendingPermission: z.object({
    permissionId: z.string(), kind: z.enum(["tool", "plan", "question", "mode", "other"]),
    toolName: z.string(), title: z.string().optional(), description: z.string().optional(),
  }).optional(),
});
export type Task = z.output<typeof task>;
const run = z.object({
  authorityManaged: z.boolean().optional(),
  id: z.string(), revision: z.number(), title: z.string(), lead: z.string(), owner: z.string(),
  leadHistory: z.array(z.object({ previous: z.string(), next: z.string(), changedAt: z.iso.datetime() })).optional(),
  placementHistory: z.array(z.object({ taskId: z.string(), from: z.string(), to: z.string(),
    provider: z.string(), revision: z.number() })).optional(),
  cancelRequested: z.boolean().optional(),
  approval: z.enum(["pending", "approved", "paused"]).optional(), expiresAt: z.number().optional(),
  combinations: z.array(z.object({
    projectId: z.string(), digest: z.string(), head: z.string().optional(), consumers: z.array(z.string()),
    inputs: z.array(z.object({ taskId: z.string(), head: z.string() })),
  })).optional(),
  team: z.object({ id: z.string(), name: z.string(), leadMemberId: z.string().optional() }).optional(),
  schedule: z.object({
    proposal: z.literal(true).optional(), source: z.string(), digest: z.string(), maxParallel: z.number(),
    requirements: z.array(z.object({ id: z.string(), text: z.string(), criteria: z.array(z.string()) })) }).optional(),
  workspaceId: z.string().nullable(), total: z.number(), completed: z.number(),
  members: z.array(z.object({ id: z.string(), rosterId: z.string().optional(), role: z.string(), peerId: z.string(), service: z.string().optional(), provider: z.string().optional() })),
  tasks: z.array(z.object({
    id: z.string(), memberId: z.string(), projectId: z.string(), parentId: z.string().optional(),
    assignmentRevision: z.int().positive().optional(), protocol: z.enum(["mcp","a2a"]).optional(), meshTaskId: z.string().optional(), agentId: z.string().optional(), confirmedProvider: z.string().optional(),
    dispatchBlocker: z.string().optional(), dispatchBase: z.string().optional(),
    requiredOS: z.string().optional(), updatedAt: z.string().optional(), baseCommit: z.string().optional(), criteria: z.array(z.string()).optional(),
    workReceipts: z.array(z.uuid()).optional(), writes: z.array(z.string()).optional(), contracts: z.array(z.string()).optional(),
    similarGoal: z.boolean().optional(), workBlocked: z.boolean().optional(), stale: z.boolean().optional(), currentPeer: z.string().optional(),
    relayed: z.object({ peerId: z.string(), role: z.string(), provider: z.string().optional(), phase: z.string(), state: z.string(), asOf: z.string() }).optional(),
    pendingEffect: z.object({ operationId: z.string().regex(/^[a-f0-9]{64}$/), owner: z.string(),
      kind: z.enum(["push", "pr", "merge", "deploy", "rollback"]), projectId: z.string() }).optional(),
    reviewDigest: z.string().optional(), outputHead: z.string().optional(), acceptedHead: z.string().optional(),
    workAtRisk: z.boolean().optional(), checkpointIssue: z.enum(["denied", "unavailable"]).optional(),
    checkpoint: z.object({ base: z.string(), tree: z.string(), digest: z.string(), availability: z.enum(["local","portable"]),
      capturedAt: z.iso.datetime().optional(), acknowledgedAt: z.iso.datetime().optional(),
      omissions: z.array(z.string()).optional() }).optional(),
    progress: z.object({ phase: z.string(), milestones: z.array(z.object({ id: z.string(), done: z.boolean() })) }).optional(),
    attempts: z.array(z.object({ retired: z.literal(true).optional(), lateResult: z.string().max(256).optional(), meshTaskId: z.string(), state: z.string(), peerId: z.string(), agentId: z.string().optional() })),
    title: z.string(), state: z.string(), waiting: z.array(z.string()), requires: z.array(z.string()),
  })),
});
export type Run = z.output<typeof run>;
const work = z.object({
  attempt: z.string(), version: z.uuid(), worker: z.string(), projectId: z.string(), repositoryId: z.string(),
  session: z.string(), caller: z.string(), state: z.enum(["active","blocked","stopped","released","drift","unused"]),
  writes: z.array(z.string()), contracts: z.array(z.string()), blockedBy: z.array(z.string()),
  decidedBy: z.string().optional(), drifted: z.boolean().optional(), acceptedBase: z.string().optional(), related: z.array(z.string()).optional(),
  decision: z.string().optional(), base: z.string(), head: z.string().optional(), updated: z.string(),
  assignment: z.object({ runId: z.string(), taskId: z.string() }).optional(),
});
export type Work = z.output<typeof work>;
const identifier = z.string().regex(/^[\w-][\w.-]{0,127}$/);
export const authorityRpc = defineRpc({
  name: "mesh.run-authority",
  input: z.strictObject({ runId: z.uuid(), revision: z.int().positive() }),
  output: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("waiting") }),
    z.strictObject({ state: z.literal("incomplete"), acknowledged: z.int().positive() }),
    z.strictObject({ state: z.enum(["verified", "reconciling"]), owner: identifier, acknowledged: z.int().positive(),
      transfers: z.array(z.strictObject({ from: identifier, to: identifier,
        epoch: z.int().positive(), revision: z.int().positive() })) }),
  ]),
});
export const commitId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const writePaths = z.array(z.string().max(240).regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine(path => path.split("/").every(part => ![".", "..", ".git"].includes(part.toLowerCase()) && !part.endsWith(".")))).max(64);
export const resources = z.array(z.string().regex(/^(?:(?:contract|migration|environment|deployment):)?[\w-][\w.-]{0,127}$/)).max(32);
export const coordinateRpc = defineRpc({
  name: "mesh.coordinate",
  input: z.strictObject({ attempt: identifier, version: z.uuid(), action: z.enum(["queue","split","consolidate","release"]),
    base: commitId.optional() }),
  output: z.object({ version: z.uuid() }),
});
export const events = defineSubscription({
  name: "mesh.events", input: z.strictObject({ generation: z.int().nonnegative().optional() }), event: z.object({
    streamId: z.uuid().optional(), revision: z.int().nonnegative().optional(),
    coordination: z.array(work).optional(), tasks: z.array(task), runs: z.array(run).optional(),
  }),
});
const alternative = z.strictObject({ peerId: identifier, provider: identifier, base: commitId });
export const replanRpc = defineRpc({
  name: "mesh.replan",
  input: z.strictObject({ runId: z.uuid(), revision: z.int().positive(), taskId: identifier, approve: alternative.optional() }),
  output: z.object({ reason: z.string(), alternative: alternative.optional() }),
});
export const planRpc = defineRpc({
  name: "mesh.plan-action",
  input: z.strictObject({ runId: z.uuid(), revision: z.int().positive(), action: z.enum(["approve", "pause", "release", "cancel"]) }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
export const terminalTaskStates = new Set(["completed", "canceled", "failed"]);
const exchangeEvents = z.array(z.object({ direction: z.enum(["to-worker", "to-lead"]), at: z.iso.datetime() })).max(2);
export const activityLimit = 20;
export const messageLimit = 2000;
export const actionRpc = defineRpc({
  name: "mesh.task-action",
  input: z.strictObject({ meshTaskId: z.string(), action: z.enum(["activity", "exchanges", "cancel"]) }),
  output: z.object({ entries: z.array(z.string()), conversation: z.object({
    meshTaskId: z.string(), worker: z.string(), peerId: z.string(), lead: z.string(), revision: z.int().positive(),
    serverId: z.string().regex(/^[\w-][\w.-]{0,127}$/).optional(),
    relay: z.object({ peerId: z.string(), role: z.string(), phase: z.string(),
      exchanges: exchangeEvents }).optional(),
    exchanges: exchangeEvents.optional(),
    messages: z.array(z.object({ text: z.string().max(messageLimit), at: z.iso.datetime({ offset: true }).optional() })).max(activityLimit),
  }).optional() }),
});

const title = z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f]+$/);
export const createRunRpc = defineRpc({
  name: "mesh.create-run",
  input: z.strictObject({
    title, lead: identifier,
    assignments: z.array(z.strictObject({
      peerId: identifier, service: identifier, projectId: identifier, role: title, title,
      roster: z.strictObject({ teamId: identifier, revision: z.string().min(1).max(128), memberId: identifier }).optional(),
      baseCommit: commitId.optional(),
      workReceipts: z.array(z.uuid()).max(64).optional(),
      writes: writePaths.optional(), contracts: resources.optional(),
      provider: identifier.optional(), parentId: identifier.optional(), requires: z.array(identifier),
    })).min(1).max(64),
  }),
  output: z.object({ id: z.uuid() }),
});
export type AssignmentDraft = z.input<typeof createRunRpc.input>["assignments"][number];

export const dispatchRpc = defineRpc({
  name: "mesh.start-assignment",
  input: z.strictObject({ runId: z.uuid(), revision: z.int().positive(), taskId: identifier,
    prompt: z.string().trim().min(1).max(48000) }),
  output: z.object({ started: z.literal(true) }),
});
