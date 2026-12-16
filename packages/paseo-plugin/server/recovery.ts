import { randomUUID } from "node:crypto";
import { MeshError } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";
import { recoveryRpc } from "../shared/recovery";

export function registerRecovery(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  // The core confirmation stays on the assigning daemon. A client can redeem
  // only its exact reviewed plan against the same coordinator and attempt.
  const pending = new Map<string, {
    tasks: typeof runtime.tasks; confirmation: string; planId: string; binding: string;
  }>();

  server.handle(recoveryRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const { runId, revision, taskId, meshTaskId } = input;
    const tasks = runtime.tasks;
    const run = tasks?.teams().find(item => item.id === runId && item.revision === revision);
    const task = run?.tasks.find(item => item.id === taskId && item.meshTaskId === meshTaskId);
    const row = tasks?.store.get(meshTaskId);
    if (!tasks || !run || !task || !row || row.direction !== "outbound" || row.protocol !== "mcp" ||
        row.callerPeerId !== run.owner || row.callerAgentId !== run.lead || row.projectId !== task.projectId ||
        row.assignment?.runId !== runId || row.assignment.taskId !== taskId) {
      throw new MeshError("FORBIDDEN", "Select a current outbound MCP attempt on its assigning host.", 403);
    }
    try {
      if (input.action === "capture") {
        pending.delete(meshTaskId);
        const saved = await tasks.checkpoint(meshTaskId);
        return { status: "saved" as const, ...saved };
      }
      if (input.action === "inspect") {
        const copy = await tasks.inspectCheckpoint(meshTaskId);
        if (runtime.tasks !== tasks || !tasks.teams().some(current => current.id === runId && current.revision === revision &&
            current.tasks.some(t => t.meshTaskId === meshTaskId && t.checkpoint?.digest === copy.digest)))
          return { status: "blocked" as const, reason: "Review current checkpoint access." };
        return { status: "inspected" as const, ...copy };
      }
      const { destination } = input;
      const binding = JSON.stringify([runId, revision, taskId, meshTaskId, destination]);
      if (input.action === "prepare") {
        pending.delete(meshTaskId);
        const { confirmation, base, tree, digest, availability } = await tasks.prepareRecovery(meshTaskId, destination);
        const planId = randomUUID();
        pending.set(meshTaskId, { tasks, planId, confirmation, binding });
        return { status: "prepared" as const, destination, base, tree, digest, availability, planId };
      }
      const plan = pending.get(meshTaskId);
      if (!plan || plan.tasks !== tasks || plan.planId !== input.planId || plan.binding !== binding) {
        return { status: "blocked" as const, reason: "Review the current attempt, checkpoint and destination again." };
      }
      pending.delete(meshTaskId);
      const next = await tasks.recover(plan.confirmation, input.effectsResolved);
      return { status: "started" as const, meshTaskId: next.meshTaskId };
    } catch (error) {
      // Do not forward backend paths, credential material or checkpoint contents.
      if (error instanceof MeshError && (error.message === "Waiting for stop confirmation." ||
          error.message === "Waiting for stop confirmation and a verified checkpoint."))
        return { status: "blocked" as const, reason: error.message };
      if (input.action === "inspect")
        return { status: "blocked" as const, reason: "Check permission and the integrity of the saved copy." };
      if (input.action === "capture" && error instanceof MeshError &&
          (error.code === "UNAUTHORIZED" || error.code === "FORBIDDEN"))
        return { status: "blocked" as const, reason: "Check mesh credentials and checkpoint access on both hosts." };
      const reason = error instanceof MeshError && error.code === "FORBIDDEN"
        ? "Check recovery policy, peer and project mappings on both hosts."
        : input.action === "capture" ? "Wait for a safe point and check the workspace and checkpoint limits."
        : input.action === "confirm" ? "Check the current owner and attempt status before requesting another recovery."
        : "Waiting for stop confirmation or a verified checkpoint. Check provider availability and project mapping.";
      return { status: "blocked" as const, reason };
    }
  });
}
