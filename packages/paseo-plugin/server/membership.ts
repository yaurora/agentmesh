import { assignmentSchema, bindA2ATask, MeshError } from "@agentmesh/core";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { registerBridge } from "./bridge";

export function membershipTool(runtime: ReturnType<typeof registerBridge>) {
  return defineAgentTool({
    name: "mesh_bind_a2a",
    description: "Attach your existing mesh_call_a2a handle to a manual team task with an explicit matching service and no requested provider. Starts no work.",
    input: z.strictObject({ meshTaskId: z.uuid(), assignment: assignmentSchema }),
    async execute({ meshTaskId, assignment }, { agent, paseo }) {
      runtime.host.capture(paseo);
      if (!runtime.tasks) return { isError: true, text: "Check mesh readiness." };
      try {
        const result = await bindA2ATask(runtime.tasks, meshTaskId, assignment, agent.id, agent.workspaceId ?? null);
        return { isError: false, text: JSON.stringify(result), structuredContent: result };
      } catch (error) {
        return { isError: true, text: error instanceof MeshError ? error.message : "Check team assignment and access." };
      }
    },
  });
}
