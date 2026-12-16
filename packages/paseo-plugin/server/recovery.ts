import { randomUUID } from "node:crypto";
import { MeshError } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";
import { recoveryRpc } from "../shared/recovery";
import { remoteInfo } from "../shared/discovery";

function issue(error: unknown) {
  return error instanceof MeshError && (error.code === "UNAUTHORIZED" || error.code === "FORBIDDEN")
    ? "denied" as const : "unavailable" as const;
}

async function eligibleDestinations(runtime: ReturnType<typeof registerBridge>, owner: string,
    row: import("@agentmesh/core").MeshTaskRecord, requiredOS?: string) {
  const client = runtime.client;
  const copy = row.checkpoint;
  if (!client || !copy) throw new Error();
  await client.refresh();
  const snapshot = client.snapshot({ type: "mcp", ...(requiredOS && { labels: { os: requiredOS } }) });
  if (!snapshot.ready || snapshot.localPeerId !== owner || runtime.client !== client) throw new Error();
  const grants = runtime.values?.recovery ?? [];
  const issues = new Set<ReturnType<typeof issue>>();
  const matches = await Promise.all(snapshot.peers.flatMap(({ peerId, services }) => {
    const service = row.calleeServiceName;
    if (peerId === owner || !services.some(s => s.name === service)) return [];
    const local = grants.filter(rule => rule.peerId === peerId && rule.repositoryId === copy.repositoryId &&
      (copy.availability === "portable" ? rule.mode === "portable" : peerId === row.calleePeerId && rule.projectId === row.projectId));
    return local.map(async ({ projectId, repositoryId }) => {
      try {
        const remote = remoteInfo.parse(await client.callMcp(peerId, service, "mesh_node_info", { projectId, baseCommit: copy.base }));
        if (remote.peerId !== peerId || remote.runtime !== "paseo" || remote.placement?.bases?.[projectId] !== copy.base) return [];
        const remoteGrants = remote.handoffs?.filter(g => g.projectId === projectId);
        if (grants.filter(g => g.peerId === peerId && g.projectId === projectId).length !== 1 ||
            !remote.allowlistedProjects.some(p => p.projectId === projectId) ||
            remoteGrants?.length !== 1 || remoteGrants[0]?.repositoryId !== repositoryId ||
            (copy.availability === "portable" && remoteGrants[0].mode !== "portable")) return [];
        return remote.placement?.providers.filter(p => p.freeSlots && p.freeSlots > 0)
          .map(p => ({ peerId, projectId, provider: p.id })) ?? [];
      } catch (error) {
        issues.add(issue(error));
        return [];
      }
    });
  }));
  if (runtime.client !== client || runtime.tasks?.store.get(row.meshTaskId)?.checkpoint?.digest !== copy.digest) throw new Error();
  return { destinations: matches.flat(), issues: [...issues].sort() };
}

export function registerRecovery(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  // The core confirmation stays on the assigning daemon. A client can redeem
  // only its exact reviewed plan against the same coordinator and attempt.
  const pending = new Map<string, {
    tasks: typeof runtime.tasks; confirmation: string; planId: string; binding: string;
    operator: import("@getpaseo/client").PaseoApi;
  }>();

  server.handle(recoveryRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const { runId, revision, taskId, meshTaskId } = input;
    const tasks = runtime.tasks;
    const run = tasks?.teams().find(item => item.id === runId && item.revision === revision);
    const task = run?.tasks.find(item => item.id === taskId && item.meshTaskId === meshTaskId);
    const row = tasks?.store.get(meshTaskId);
    if (!tasks || !run || !task || !row || row.direction !== "outbound" || row.protocol !== "mcp" ||
        row.callerPeerId !== run.owner || row.projectId !== task.projectId ||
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
      const copy = task.checkpoint;
      if (!copy) return { status: "blocked" as const, reason: "Review the current checkpoint and recovery grants." };
      const destinations = () => eligibleDestinations(runtime, run.owner, row, task.requiredOS);
      if (input.action === "destinations") return { status: "eligible" as const, ...await destinations() };
      const { destination } = input;
      const binding = JSON.stringify([runId, revision, taskId, meshTaskId, copy.digest, run.lead, destination]);
      const eligible = async () => (await destinations()).destinations.some(d =>
        d.peerId === destination.peerId && d.projectId === destination.projectId && d.provider === destination.provider);
      const unavailable = { status: "blocked" as const, reason: "Refresh recovery destinations and verify access, provider and capacity." };
      if (input.action === "prepare") {
        pending.delete(meshTaskId);
        if (!await eligible()) return unavailable;
        const effects = copy.availability === "portable" ? (await tasks.inspectCheckpoint(meshTaskId)).brief.effects : [];
        const { confirmation, ...checkpoint } = await tasks.prepareRecovery(meshTaskId, destination);
        if (checkpoint.digest !== copy.digest || runtime.tasks !== tasks) return unavailable;
        const planId = randomUUID();
        pending.set(meshTaskId, { tasks, planId, confirmation, binding, operator: paseo });
        return { status: "prepared" as const, destination, ...checkpoint, planId, effects, previousPeer: row.calleePeerId,
          remainingChecks: task.criteria ?? [], uncovered: !!task.workAtRisk };
      }
      const plan = pending.get(meshTaskId);
      if (!plan || plan.tasks !== tasks || plan.operator !== paseo || plan.planId !== input.planId || plan.binding !== binding) {
        return { status: "blocked" as const, reason: "Review the current attempt, checkpoint and destination again." };
      }
      pending.delete(meshTaskId);
      if (!await eligible()) return unavailable;
      const next = await tasks.recover(plan.confirmation, input.effectsResolved);
      return { status: "started" as const, meshTaskId: next.meshTaskId };
    } catch (error) {
      // Do not forward backend paths, credential material or checkpoint contents.
      if (error instanceof MeshError && (error.message === "Waiting for stop confirmation." ||
          error.message === "Waiting for stop confirmation and a verified checkpoint."))
        return { status: "blocked" as const, reason: error.message };
      if (input.action === "destinations")
        return { status: "blocked" as const, reason: issue(error) === "denied"
          ? "Access denied. Check mesh credentials and discovery policy."
          : "Could not reach the mesh. Check the connection and refresh." };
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
