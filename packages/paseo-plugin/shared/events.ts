import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const task = z.object({
  meshTaskId: z.string(), peerId: z.string(), projectId: z.string(),
  agentId: z.string().optional(), workspaceId: z.string().optional(),
  direction: z.enum(["inbound", "outbound"]), protocol: z.enum(["mcp", "a2a"]),
  state: z.enum(["submitted", "working", "input_required", "completed", "failed", "canceled"]),
  lastSummary: z.string().optional(),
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
  id: z.string(), revision: z.number(), title: z.string(), lead: z.string(), owner: z.string(),
  approval: z.enum(["pending", "approved", "paused"]).optional(), expiresAt: z.number().optional(),
  schedule: z.object({ source: z.string(), digest: z.string(), maxParallel: z.number(),
    requirements: z.array(z.object({ id: z.string(), text: z.string(), criteria: z.array(z.string()) })) }).optional(),
  workspaceId: z.string().nullable(), total: z.number(), completed: z.number(),
  members: z.array(z.object({ id: z.string(), role: z.string(), peerId: z.string(), service: z.string().optional(), provider: z.string().optional() })),
  tasks: z.array(z.object({
    id: z.string(), memberId: z.string(), projectId: z.string(), parentId: z.string().optional(),
    protocol: z.enum(["mcp","a2a"]).optional(), meshTaskId: z.string().optional(), agentId: z.string().optional(), confirmedProvider: z.string().optional(),
    updatedAt: z.string().optional(), baseCommit: z.string().optional(), criteria: z.array(z.string()).optional(),
    writes: z.array(z.string()).optional(), contracts: z.array(z.string()).optional(),
    stale: z.boolean().optional(), currentPeer: z.string().optional(),
    relayed: z.object({ peerId: z.string(), role: z.string(), provider: z.string().optional(), phase: z.string(), state: z.string(), asOf: z.string() }).optional(),
    checkpoint: z.object({ base: z.string(), tree: z.string(), digest: z.string(), availability: z.enum(["local","portable"]) }).optional(),
    progress: z.object({ phase: z.string(), milestones: z.array(z.object({ id: z.string(), done: z.boolean() })) }).optional(),
    attempts: z.array(z.object({ meshTaskId: z.string(), state: z.string(), peerId: z.string(), agentId: z.string().optional() })),
    title: z.string(), state: z.string(), waiting: z.array(z.string()), requires: z.array(z.string()),
  })),
});
export type Run = z.output<typeof run>;
export const events = defineSubscription({
  name: "mesh.events", input: z.strictObject({}), event: z.object({
    streamId: z.uuid().optional(), revision: z.int().nonnegative().optional(),
    tasks: z.array(task), runs: z.array(run).optional(),
  }),
});
export const planRpc = defineRpc({
  name: "mesh.plan-action",
  input: z.strictObject({ runId: z.uuid(), revision: z.int().positive(), action: z.enum(["approve", "pause", "release"]) }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
export const actionRpc = defineRpc({
  name: "mesh.task-action",
  input: z.strictObject({ meshTaskId: z.string(), action: z.enum(["activity", "cancel"]) }),
  output: z.object({ entries: z.array(z.string()) }),
});
