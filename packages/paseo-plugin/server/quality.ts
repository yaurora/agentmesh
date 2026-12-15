import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MeshError, QualityGates, type QualityCandidate } from "@agentmesh/core";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";
import { inspectionCell, qualityRpc } from "../shared/quality";

const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function denied(): never {
  throw new MeshError("FORBIDDEN", "Check project access and reopen Evidence for the current candidate.", 403);
}

export function registerQuality(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  const verified = new Map<string, string>();
  let scope = runtime.tasks;
  function authorized(runId: string) {
    if (scope !== runtime.tasks) {
      verified.clear();
      scope = runtime.tasks;
    }
    const run = scope?.teams().find(r => r.id === runId);
    if (run?.tasks.length && run.tasks.every(task => runtime.values?.allowedProjectIds.includes(task.projectId))) return run;
  }

  // A manual inspection can cover a combined revision only when each project
  // already has one unambiguous, independently verifiable output.
  function inputs(runId: string) {
    const run = authorized(runId);
    if (!run || (run.schedule && run.approval !== "approved")) return;
    const candidate: QualityCandidate = {
      runId, planRevision: run.revision, stage: "integration", orderedTaskIds: [],
      dependencies: run.schedule ? { source: run.schedule.digest } : {}, contributors: [], repositories: [], criteria: [],
    };
    const pending = [...run.tasks];
    while (pending.length) {
      const index = pending.findIndex(item => item.requires.every(parent => candidate.orderedTaskIds.includes(parent)));
      if (index < 0) return;
      const task = pending.splice(index, 1)[0]!;
      const row = task.meshTaskId && runtime.tasks?.store.get(task.meshTaskId);
      if (!row || row.projectId !== task.projectId || row.state !== "completed" || !row.remoteAgentId || !row.git?.headSha ||
          !commit.test(row.git.headSha) || row.git.dirty !== false || !task.criteria?.length) return;
      const repo = candidate.repositories.find(item => item.projectId === task.projectId);
      if (repo && (repo.head !== row.git.headSha || repo.base !== (task.baseCommit ?? ""))) return;
      if (!repo) candidate.repositories.push({ projectId: task.projectId, base: task.baseCommit ?? "", head: row.git.headSha });
      candidate.orderedTaskIds.push(task.id);
      candidate.contributors.push({ peerId: row.calleePeerId, principalId: row.remoteAgentId,
        ...(row.confirmedProvider && { provider: row.confirmedProvider }) });
      for (const [i, title] of task.criteria.entries()) {
        const id = createHash("sha256").update(JSON.stringify([task.id, i, title])).digest("hex");
        candidate.criteria.push({ id, title, cells: [{
          id: inspectionCell, kind: "manual", required: true, checkId: task.id, peerId: run.owner,
          taskId: task.id, attemptId: row.meshTaskId, environment: {},
        }] });
      }
    }
    return candidate;
  }

  let gates: QualityGates | undefined;
  let storeFailed = false;
  function unavailable(): never {
    throw new MeshError("UNREADY", "Check the quality evidence store and retry inspection.");
  }
  let loaded: Promise<QualityGates> | undefined;
  const openGates = () => QualityGates.open(runtime.dataDir, {
    candidateApproved(candidate, digest) {
      const source = inputs(candidate.runId);
      if (!source || verified.get(candidate.runId) !== digest) return false;
      for (const repo of source.repositories) {
        if (!repo.base) repo.base = candidate.repositories.find(r => r.projectId === repo.projectId)?.base ?? "";
      }
      return isDeepStrictEqual(source, candidate);
    },
    verifyResult(peerId, result) {
      // This operator RPC identifies the owning host. It cannot prove an individual identity or CI verdict.
      const run = authorized(result.runId);
      if (peerId === run?.owner && result.cellId === inspectionCell) {
        return { peerId, principalId: "paseo-operator", readOnly: true };
      }
    },
  }).then(value => {
    storeFailed = false;
    return gates = value;
  }).catch(() => {
    storeFailed = true;
    loaded = undefined;
    return unavailable();
  });

  server.handle(qualityRpc, async (input, { paseo }) => {
    const { runId } = input;
    if (!authorized(runId)) denied();
    const candidate = inputs(runId);
    if (!candidate) {
      if (input.action !== "inspect") denied();
      return { ready: false as const, reason: "Evidence requires completed tasks with criteria and one clean, verified commit per project." };
    }
    runtime.host.capture(paseo);
    const store = await (loaded ??= openGates());
    try {
      const projects = await runtime.host.listProjects();
      for (const repo of candidate.repositories) {
        const cwd = projects.find(p => p.projectId === repo.projectId)?.rootPath;
        if (!cwd || !isAbsolute(cwd)) denied();
        const options = { cwd, timeout: 5000, shell: false, env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_REPLACE_OBJECTS: "1",
          GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
        } };
        if (!repo.base) {
          const parent = await execCommand("git", ["rev-parse", "--verify", repo.head + "^"], options);
          repo.base = parent.stdout.trim();
        }
        if (!commit.test(repo.base)) throw new MeshError("UNREADY", "Check the Git base.");
        await execCommand("git", ["merge-base", "--is-ancestor", repo.base, repo.head], options);
      }
    } catch (error) {
      verified.delete(runId);
      if (error instanceof MeshError && error.code === "FORBIDDEN") throw error;
      const reason = "Check the approved local projects and Git ancestry of the candidate.";
      if (input.action !== "inspect") throw new MeshError("UNREADY", reason);
      return { ready: false as const, reason };
    }
    const digest = QualityGates.candidateDigest(candidate);
    if (!digest) {
      verified.delete(runId);
      if (input.action !== "inspect") denied();
      return { ready: false as const, reason: "Check candidate identifiers and the limit of 256 criteria per inspection." };
    }
    verified.set(runId, digest);
    let state = await store.begin(candidate);
    if (input.action !== "inspect") {
      const row = state.criteria.find(item => item.id === input.criterionId);
      const cell = row?.cells[0];
      if (!row || !cell || input.revision !== state.revision || input.candidateDigest !== state.candidateDigest ||
          cell.status !== "untested") denied();
      const now = Date.now();
      state = await store.record(cell.peerId, {
        version: 1, runId, candidateDigest: input.candidateDigest, criterionId: row.id,
        taskId: cell.taskId, attemptId: cell.attemptId, cellId: cell.id, checkId: cell.checkId,
        sequence: 1, executionId: randomUUID(), outcome: input.action, environment: {}, startedAt: now, finishedAt: now,
      }, input.revision);
    }
    if (!authorized(runId)) denied();
    return { ...state, criteria: state.criteria.map(row => ({ ...row, title: row.title ?? denied() })) };
  });
  return { snapshot(runId: string) {
    if (!authorized(runId)) return;
    if (storeFailed || (loaded && !gates)) unavailable();
    return verified.has(runId) ? gates?.snapshot(runId) : undefined;
  } };
}
