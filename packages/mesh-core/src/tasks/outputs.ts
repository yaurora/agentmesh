import { createHash } from "node:crypto";
import type { ReleaseCoordinator } from "../delivery/release.js";
import type { TeamRun } from "./runs.js";
import type { MeshTaskRecord } from "./store.js";

interface Output {
  pendingEffect?: ReturnType<ReleaseCoordinator["pendingEffect"]>;
  reviewDigest?: string;
  outputHead?: string;
  acceptedHead?: string;
}

// Component inspection is scoped to a dependency closure. Combined acceptance
// still requires the separate QualityGates decision over the entire candidate.
export function evaluateOutputs(run: TeamRun, latest: (id: string) => MeshTaskRecord | undefined,
    releases: ReleaseCoordinator, allowed: readonly string[]) {
  const outputs = new Map<string, Output>();
  function evaluate(task: TeamRun["tasks"][number]): Output {
    const previous = outputs.get(task.id);
    if (previous) return previous;
    const inputs = task.requires.map(id => evaluate(run.tasks.find(t => t.id === id)!));
    const row = latest(task.id);
    const pendingEffect = releases.pendingEffect(run.id, task.projectId) ??
      inputs.find(input => input.pendingEffect)?.pendingEffect;
    const result: Output = { pendingEffect };
    outputs.set(task.id, result);
    const head = row?.git?.headSha;
    if (!row || row.retired || row.stale || row.state !== "completed" || !row.remoteAgentId ||
        row.git?.dirty !== false || !head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
        !task.criteria?.length || !allowed.includes(row.projectId) || pendingEffect ||
        inputs.some(input => !input.acceptedHead)) return result;
    result.outputHead = head;
    result.reviewDigest = createHash("sha256").update(JSON.stringify([
      run.owner, run.id, task.id, task.title, task.criteria, task.baseCommit, task.writes, task.contracts,
      row.meshTaskId, row.calleePeerId, row.projectId, head, inputs.map(input => input.reviewDigest),
    ])).digest("hex");
    if (row.acceptedOutputDigest === result.reviewDigest) result.acceptedHead = head;
    return result;
  }
  run.tasks.forEach(evaluate);
  return outputs;
}

// A consumer can only use the reviewed set of inputs for its own repository.
export function integrationChoices(run: TeamRun, outputs: Map<string, Output>) {
  const choices = new Map<string, { projectId: string; digest: string; head?: string;
    inputs: { taskId: string; head: string; review: string }[]; consumers: string[] }>();
  function add(projectId: string, keys: string[], consumer?: string) {
    const tasks = run.tasks.filter(t => t.projectId === projectId && keys.includes(t.id));
    if (tasks.length < 2 || tasks.some(t => !outputs.get(t.id)?.acceptedHead || !t.writes?.length)) return;
    const inputs = tasks.map(t => ({ taskId: t.id, head: outputs.get(t.id)!.acceptedHead!, review: outputs.get(t.id)!.reviewDigest! }));
    if (new Set(inputs.map(input => input.head)).size < 2) return;
    const digest = createHash("sha256").update(JSON.stringify([run.id, projectId, inputs])).digest("hex");
    const saved = run.integrated?.find(item => item.digest === digest);
    const choice = choices.get(digest) ?? { projectId, inputs, digest, consumers: [] as string[], ...(saved && { head: saved.head }) };
    if (consumer) choice.consumers.push(consumer);
    choices.set(digest, choice);
  }
  if (run.schedule && run.approval === "approved" && !run.cancelRequested) {
    for (const task of run.tasks) add(task.projectId, task.requires, task.id);
    for (const project of new Set(run.tasks.map(t => t.projectId))) {
      const group = run.tasks.filter(t => t.projectId === project);
      if (![...choices.values()].some(c => c.projectId === project && c.head &&
          group.every(t => c.inputs.some(i => i.taskId === t.id) || outputs.get(t.id)?.outputHead === c.head)))
        add(project, group.map(t => t.id));
    }
  }
  return [...choices.values()];
}
