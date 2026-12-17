import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().regex(/^[\w-][\w.-]{0,127}$/);
const model = z.string().regex(/^[\w.:/-]{1,256}$/);
export const launchRequest = z.strictObject({ provider: id, model });
export const workerReport = z.strictObject({
  provider: id, model: model.optional(),
  usage: z.object({
    inputTokens: z.int().nonnegative().optional(), cachedInputTokens: z.int().nonnegative().optional(),
    outputTokens: z.int().nonnegative().optional(), totalCostUsd: z.number().nonnegative().optional(),
  }).optional(),
});
export const routingRpc = defineRpc({
  name: "mesh.attempt-routing",
  input: z.strictObject({ runId: z.uuid(), revision: z.int().positive(), taskId: id, meshTaskId: id }),
  // Workers on builds before ADR-0010 still report a gateway flag; strip it.
  output: z.object({ meshTaskId: id, requested: z.object(launchRequest.shape).optional(), observed: workerReport }),
});
