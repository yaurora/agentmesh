import { respondPermissionRpc } from "../shared/tasks";
import { workScope, assignmentSchema, progressSchema, MeshError, TASK_BLOCKED, type TaskCoordinator } from "@agentmesh/core";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { registerBridge } from "./bridge";

const id = z.string().min(1).max(256);
const spawnInput = z.strictObject({
  peerId: id, serviceName: id.optional(), projectId: id, title: id, prompt: z.string().min(1).max(48000),
  workReceipts: workScope.shape.workReceipts.optional(),
  writes: workScope.shape.writes.optional(), contracts: workScope.shape.contracts.optional(),
  assignment: assignmentSchema.optional(), workspaceId: id.optional(), idempotencyKey: id.optional(),
  createWorktree: z.strictObject({
    action: z.enum(["branch-off", "checkout"]), branchName: id.optional(), refName: id.optional(), baseBranch: id.optional(),
    checkoutSource: z.strictObject({ kind: z.literal("change_request"), forge: id, number: z.int().positive() }).optional(),
  }).optional(),
}).refine(value => Boolean(value.workspaceId) !== Boolean(value.createWorktree), "Select a workspace or request a worktree.");

// Historical records may still contain a roster. Expose only the execution to the UI and MCP.
export function executionView(run: ReturnType<TaskCoordinator["teams"]>[number]) {
  const members = run.members.map(({ rosterId, ...member }) => member);
  if (!run.schedule?.delivery) return { ...run, members };
  const { delivery, ...schedule } = run.schedule;
  return { ...run, members, schedule: { ...schedule, source: "Saved execution" } };
}

export function registerTasks(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  function tasks() {
    if (!runtime.tasks) throw new MeshError("UNREADY", "Check mesh bridge startup, bridge.token permissions and the configured port.");
    return runtime.tasks;
  }

  function tool<S extends z.ZodType>(name: string, description: string, input: S,
      run: (tasks: TaskCoordinator, input: z.output<S>, agentId: string, workspaceId: string | null) => Promise<unknown>) {
    return defineAgentTool({
      name, description, input,
      async execute(args, { agent, paseo }) {
        runtime.host.capture(paseo);
        try {
          const structuredContent = await run(tasks(), args, agent.id, agent.workspaceId);
          return { isError: false, text: JSON.stringify(structuredContent), structuredContent };
        } catch (error) {
          const message = error instanceof MeshError ? error.message : "Mesh task failed. Check host settings and access.";
          return { isError: true, text: message };
        }
      },
    });
  }

  const task = z.strictObject({ meshTaskId: id });
  function owned(tasks: TaskCoordinator, id: string, agentId: string) {
    const row = tasks.store.get(id);
    if (row?.callerAgentId !== agentId || (row.assignment && !tasks.teams().some(run =>
        run.id === row.assignment!.runId && run.lead === agentId)))
      throw new MeshError("FORBIDDEN", "Task belongs to a different agent.", 403);
    return tasks;
  }
  const tools = [
    tool("mesh_run_status", "Inspect the status and progress of your existing execution.", z.strictObject({ runId: z.uuid() }),
      async (tasks, { runId }, lead) => {
        const run = tasks.teams().find(r => r.id === runId && r.lead === lead);
        if (!run) throw new MeshError("FORBIDDEN", "Check execution ownership.");
        return executionView(run);
      }),
    tool("mesh_report_progress", "Report phase and milestones. Set handoff to request a safe checkpoint. Include only approved transfer notes in brief. Set shareWith to authorize a lead peer, or shareTask to relay a consenting child's status.",
      progressSchema.extend({ shareTask: id.optional() }),
      (tasks, { shareTask, ...input }, agent) => tasks.progress(agent, input, shareTask)),
    tool("mesh_call_a2a", "Delegate to an advertised A2A 1.0 service. For coding peers supply an allowed project ID. Reuse one idempotencyKey for the same submission, including retries.",
      z.strictObject({ peerId: id, serviceName: id, projectId: id.optional(), idempotencyKey: id.optional(), prompt: z.string().trim().min(1).max(48000) }),
      async (_, input, agentId, workspace) => {
        if (!runtime.a2a) throw new MeshError("UNREADY", "Check A2A bridge readiness.");
        return runtime.a2a.call(input, agentId, workspace);
      }),
    tool("mesh_spawn_task", "Delegate to a remote workspace. Protected projects require branch-off at a full commit, declared writes and any accepted workReceipts.", spawnInput,
      (tasks, args, agentId, workspace) => tasks.spawn(agentId, args, workspace)),
    tool("mesh_send_task", "Send a follow-up to your delegated task.",
      task.extend({ prompt: z.string().min(1).max(48000), behavior: z.enum(["queue", "steer", "interrupt"]).default("queue") }),
      (tasks, args, agent) => owned(tasks, args.meshTaskId, agent).send(args.meshTaskId, args.prompt, args.behavior)),
    tool("mesh_task_status", "Read task state, recent activity and Git status.", task,
      (tasks, args, agent) => owned(tasks, args.meshTaskId, agent).status(args.meshTaskId)),
    tool("mesh_cancel_task", "Stop the remote agent. Keep history unless archive is explicitly set.",
      task.extend({ archive: z.boolean().default(false) }),
      (tasks, args, agent) => owned(tasks, args.meshTaskId, agent).cancel(args.meshTaskId, args.archive)),
  ];
  server.handle(respondPermissionRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    try {
      const task = tasks().store.get(input.meshTaskId);
      if (task?.pendingPermission?.kind === "tool") throw new MeshError("FORBIDDEN", "Interactive tool requests are blocked.");
      if (task?.protocol === "a2a") {
        if (!runtime.a2a) throw new MeshError("UNREADY", "Check A2A bridge readiness.");
        await runtime.a2a.respondPermission(input);
      } else await tasks().respondPermission(input);
      return { ok: true as const };
    } catch (error) {
      if (error instanceof MeshError) return { ok: false as const, code: error.code, message: error.message };
      return { ok: false as const, code: "UNAVAILABLE", message: "Check peer access and pending permission." };
    }
  });

  const removers = [
    server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
      runtime.host.capture(paseo);
      const coordinator = runtime.tasks;
      if (request.kind === "tool" && coordinator?.inbound(agent.id)) {
        const reason = TASK_BLOCKED + ". The executor requested interactive tool approval.";
        try {
          await runtime.host.respondPermission(agent.id, request.id, "deny", reason);
        } finally {
          await coordinator.settle(agent.id, "failed", reason);
        }
        return;
      }
      await coordinator?.permission(agent.id, {
        permissionId: request.id, kind: request.kind, toolName: request.name, title: request.title, description: request.description,
      });
    }),
    server.addHook("agent.permission.after", async ({ agent, requestId }, { paseo }) => {
      runtime.host.capture(paseo);
      await runtime.tasks?.resolved(agent.id, requestId);
    }),
    server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      runtime.host.capture(paseo);
      await runtime.tasks?.settle(agent.id, "failed", "Remote agent closed unexpectedly.");
    }),
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      runtime.host.capture(paseo);
      await runtime.tasks?.settle(agent.id, "canceled", "Remote agent archived.");
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      runtime.host.capture(paseo);
      const coordinator = runtime.tasks;
      if (!coordinator?.inbound(agent.id)) return;
      let summary: string = outcome.kind;
      if (turnId) {
        const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
        for (const entry of page.entries) {
          if (entry.turnId === turnId && entry.item.type === "assistant_message") summary = entry.item.text;
        }
      }
      await coordinator.settle(agent.id, outcome.kind, summary, await runtime.host.gitStatus(agent.cwd));
    }),
  ];
  return { tools, async dispose() { for (const remove of removers) await remove(); } };
}
