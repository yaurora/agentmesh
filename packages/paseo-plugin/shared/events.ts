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
export const events = defineSubscription({
  name: "mesh.events", input: z.strictObject({}), event: z.object({ tasks: z.array(task) }),
});
export const actionRpc = defineRpc({
  name: "mesh.task-action",
  input: z.strictObject({ meshTaskId: z.string(), action: z.enum(["activity", "cancel"]) }),
  output: z.object({ entries: z.array(z.string()) }),
});
