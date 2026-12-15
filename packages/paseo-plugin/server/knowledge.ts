import { KnowledgeStore, measureOutcomes, MeshError, type ChangeOutcome, type QualityGates } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { knowledgeRpc, lessonLifetime } from "../shared/knowledge";
import type { registerBridge } from "./bridge";

const day = 86_400_000;

function unavailable(): never {
  throw new MeshError("FORBIDDEN", "Check local project access, current integration evidence and lesson version.", 403);
}

// This is a local operator RPC. Agent tools cannot curate or export lessons.
export function registerKnowledge(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>,
    quality: Pick<QualityGates, "snapshot">) {
  let pending: Promise<KnowledgeStore> | undefined;
  function runs(projectId: string) {
    const allowed = runtime.values?.allowedProjectIds ?? [];
    if (!allowed.includes(projectId)) return [];
    return runtime.tasks?.teams().filter(run => run.tasks.every(t => allowed.includes(t.projectId)) &&
      run.tasks.some(t => t.projectId === projectId)) ?? [];
  }

  function evidence(projectId: string, runId: string) {
    if (!runs(projectId).some(run => run.id === runId)) return;
    const result = quality.snapshot(runId);
    const repository = result?.repositories.find(repo => repo.projectId === projectId);
    if (!repository || result?.stage !== "integration") return;
    return { digest: result.candidateDigest, verified: result.ready, head: repository.head };
  }

  server.handle(knowledgeRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const { runId, projectId } = input;
    if (!runs(projectId).some(run => run.id === runId)) unavailable();
    const store = await (pending ??= KnowledgeStore.open(runtime.dataDir, {
      operator: "local-operator",
      access: id => runs(id).length ? "maintain" : undefined,
      source: evidence,
    }).catch(() => {
      pending = undefined;
      throw new MeshError("UNREADY", "Check the project knowledge store and retry.");
    }));
    if (input.action === "propose") {
      const source = evidence(projectId, runId);
      if (!source?.verified || input.digest !== source.digest || input.expiresAt > Date.now() + lessonLifetime) unavailable();
      await store.propose({
        projectId, kind: input.kind, claim: input.claim, revisions: [source.head], expiresAt: input.expiresAt,
        taskType: "integration", environment: "local", contract: projectId,
        sources: [{ id: runId, digest: source.digest }],
      });
    } else if (input.action !== "inspect") {
      if (!store.reviewQueue(projectId).some(row => row.id === input.id && row.version === input.version)) unavailable();
      await store.review(input.id, input.version, input.action);
    }

    const all = runs(projectId);
    if (!all.some(run => run.id === runId)) {
      if (input.action === "inspect") unavailable();
      throw new MeshError("FORBIDDEN", "Lesson saved. Access changed. Reopen the project to refresh.", 403);
    }
    let source: ReturnType<typeof evidence> = undefined;
    const now = Date.now();
    const changes: ChangeOutcome[] = all.map(run => {
      const result = quality.snapshot(run.id);
      const integration = result?.stage === "integration" && result.repositories.some(r => r.projectId === projectId)
        ? result : undefined;
      if (run.id === runId && integration?.ready) {
        const repo = integration.repositories.find(r => r.projectId === projectId)!;
        source = { digest: integration.candidateDigest, verified: true, head: repo.head };
      }
      const local = run.tasks.filter(t => t.projectId === projectId);
      const requirements = run.schedule?.requirements.filter(req =>
        local.some(t => req.criteria.some(title => t.criteria?.includes(title))));
      return {
        projectId, changeId: run.id, observedAt: now, sequence: run.revision,
        requirements: requirements?.map(req => ({
          id: req.id, verified: req.criteria.every(title => {
            const owners = run.tasks.filter(task => task.criteria?.includes(title));
            return !!owners.length && owners.every(task => integration?.criteria.some(row =>
              row.title === title && row.status === "passed" && row.cells.some(cell => cell.taskId === task.id)));
          }),
        })),
        tasks: local.map(t => ({
          // A second attempt is a replacement. Reconnecting to the same attempt never counts.
          recovery: t.attempts.length < 2 ? undefined : t.state === "completed" ? "completed"
            : t.state === "failed" || t.state === "canceled" ? "failed" : "pending",
          id: t.id, completedAt: t.state === "completed" && t.updatedAt ? Date.parse(t.updatedAt) : undefined,
        })),
        firstAssessment: integration?.firstAssessment && {
          ...integration.firstAssessment, repaired: integration.repairs.length > 0,
        },
        accepted: integration?.ready, closedAt: integration?.approvedAt,
      };
    });
    const range = { projectId, from: now - 30 * day, to: now + 1, windowMs: 7 * day, currency: "USD" };
    const result = measureOutcomes(changes, range);
    return { lessons: store.reviewQueue(projectId).filter(item => item.status !== "revoked"), source: source ?? null,
      metrics: result.metrics, observedAt: now, from: range.from, windowMs: range.windowMs };
  });
}
