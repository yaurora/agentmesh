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
