import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const task = z.strictObject({ runId: z.uuid(), revision: z.int().positive(), taskId: id, meshTaskId: id });
export const destination = z.strictObject({ peerId: id, projectId: id, provider: id });
const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const checkpoint = z.object({
  base: commit, tree: commit, digest: z.string().regex(/^[0-9a-f]{64}$/), availability: z.enum(["local", "portable"]),
});
export const recoveryRpc = defineRpc({
  name: "mesh.recovery",
  input: z.discriminatedUnion("action", [
    task.extend({ action: z.literal("capture") }),
    task.extend({ action: z.literal("prepare"), destination }),
    task.extend({ action: z.literal("confirm"), destination, planId: z.uuid(), effectsResolved: z.literal(true) }),
  ]),
  output: z.discriminatedUnion("status", [
    checkpoint.extend({ status: z.literal("saved") }),
    checkpoint.extend({ status: z.literal("prepared"), planId: z.uuid(), destination }),
    z.object({ status: z.literal("started"), meshTaskId: id }),
    z.object({ status: z.literal("blocked"), reason: z.string() }),
  ]),
});
export type RecoveryAction = z.output<typeof recoveryRpc.input>;
