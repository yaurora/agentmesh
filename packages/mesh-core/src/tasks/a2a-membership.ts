import { MeshError } from "../client/errors.js";
import type { TaskCoordinator } from "./coordinator.js";
import { assignmentSchema, type Assignment } from "./runs.js";

// Bind only an authenticated, already correlated service task. Never replay
// SendMessage or infer a runtime identity from the advertised service name.
export async function bindA2ATask(tasks: TaskCoordinator, meshTaskId: string, input: Assignment,
    lead: string, workspaceId: string | null) {
  const assignment = assignmentSchema.parse(input);
  const row = tasks.store.get(meshTaskId);
  const run = tasks.teams().find(item => item.id === assignment.runId);
  const task = run?.tasks.find(item => item.id === assignment.taskId);
  const member = run?.members.find(item => item.id === task?.memberId);
  if (!run || run.schedule || run.revision !== assignment.revision || run.lead !== lead ||
      run.workspaceId !== workspaceId || !task || task.waiting.length || task.meshTaskId ||
      !member || member.provider || !member.service || !row || row.retired || row.assignment ||
      row.protocol !== "a2a" || row.direction !== "outbound" || !row.remoteTaskId ||
      row.callerPeerId !== run.owner || row.callerAgentId !== lead || (row.localWorkspaceId ?? null) !== workspaceId ||
      row.projectId !== task.projectId || row.calleePeerId !== member.peerId || row.calleeServiceName !== member.service) {
    throw new MeshError("FORBIDDEN", "Check A2A task ownership, team slot, project, service and prerequisites.", 403);
  }
  await tasks.store.bindTask(meshTaskId, assignment);
  return { meshTaskId, assignment, protocol: "a2a" as const, peerId: member.peerId, serviceName: member.service };
}
