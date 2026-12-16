import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MeshError, QualityGates, safeArtifactPath, safeText, type QualityCandidate } from "@agentmesh/core";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";
import { acceptOutputRpc, changesRpc, combineRpc, inspectionCell, qualityRpc, resultRpc, type QualityRequest } from "../shared/quality";

const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function criterionId(taskId: string, index: number, title: string) {
  return createHash("sha256").update(JSON.stringify([taskId, index, title])).digest("hex");
}

function denied(): never {
  throw new MeshError("FORBIDDEN", "Check project access and reopen Evidence for the current candidate.", 403);
}

function gitOptions(cwd: string) {
  return { cwd, timeout: 5000, maxBuffer: 1_048_576, shell: false, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_OPTIONAL_LOCKS: "0",
  } };
}

async function preview(cwd: string, base: string, head: string, scopes: string[][]) {
  const options = gitOptions(cwd);
  const diff = async (format: string[], paths: string[]) => (await execCommand("git", [
    "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=", "diff",
    "--relative", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=all",
    ...format, base, head, "--", ...paths,
  ], options)).stdout;
  const entries = (await diff(["--numstat", "-z"], ["."])).split("\0").filter(Boolean);
  const paths = entries.flatMap(entry => {
    const path = /^\d+\t\d+\t(.+)$/.exec(entry)?.[1];
    if (!path || !safeArtifactPath(path) || !scopes.some(scope =>
        !scope.length || scope.some(p => path === p || path.startsWith(p + "/")))) return [];
    return [path];
  });
  const selected = paths.slice(0, 100);
  const raw = selected.length ? await diff(["--unified=0"], selected) : "";
  const patch = safeText(raw, 32768);
  return { base, head, files: selected.length, patch, omitted: entries.length > paths.length || patch.includes("[redacted]"),
    truncated: paths.length > selected.length || Buffer.byteLength(raw) > 32768 };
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

  server.handle(acceptOutputRpc, async ({ runId, taskId, revision, meshTaskId, head, reviewDigest }) => {
    const run = authorized(runId);
    const tasks = runtime.tasks;
    if (!tasks || run?.revision !== revision || !run.tasks.some(t => t.id === taskId && t.meshTaskId === meshTaskId)) denied();
    await tasks.acceptOutput(runId, taskId, meshTaskId, head, reviewDigest);
    if (runtime.tasks !== tasks || !authorized(runId)) denied();
    return { accepted: true as const };
  });

  server.handle(combineRpc, async ({ runId, revision, digest }, { paseo }) => {
    const tasks = runtime.tasks;
    if (!tasks || authorized(runId)?.revision !== revision) denied();
    runtime.host.capture(paseo);
    const head = await tasks.combine(runId, revision, digest);
    if (runtime.tasks !== tasks || authorized(runId)?.revision !== revision) denied();
    return { head };
  });

  // A manual inspection can cover a combined revision only when each project
  // already has one unambiguous, independently verifiable output.
  function inputs(runId: string) {
    const run = authorized(runId);
    if (!run || run.cancelRequested || (run.schedule && run.approval !== "approved")) return;
    const candidate: QualityCandidate = {
      runId, planRevision: run.revision, stage: "integration", orderedTaskIds: [],
      dependencies: run.schedule ? { source: run.schedule.digest } : {}, contributors: [], repositories: [], criteria: [],
    };
    const combined = new Map<string, string>();
    for (const choice of run.combinations) {
      if (!choice.head || !run.tasks.every(t => t.projectId !== choice.projectId || t.outputHead === choice.head ||
          choice.inputs.some(i => i.taskId === t.id && i.head === t.acceptedHead))) continue;
      combined.set(choice.projectId, choice.head);
      candidate.dependencies[choice.digest] = choice.head;
    }
    const pending = [...run.tasks];
    while (pending.length) {
      const index = pending.findIndex(item => item.requires.every(parent => candidate.orderedTaskIds.includes(parent)));
      if (index < 0) return;
      const task = pending.splice(index, 1)[0]!;
      const row = task.meshTaskId && runtime.tasks?.store.get(task.meshTaskId);
      if (task.pendingEffect || task.stale || !row || row.projectId !== task.projectId || row.state !== "completed" || !row.remoteAgentId || !row.git?.headSha ||
          !commit.test(row.git.headSha) || row.git.dirty !== false || !task.criteria?.length) return;
      const head = combined.get(task.projectId) ?? row.git.headSha;
      const repo = candidate.repositories.find(item => item.projectId === task.projectId);
      if (repo && (repo.head !== head || repo.base !== (task.baseCommit ?? ""))) return;
      if (!repo) candidate.repositories.push({ projectId: task.projectId, base: task.baseCommit ?? "", head });
      candidate.orderedTaskIds.push(task.id);
      candidate.contributors.push({ peerId: row.calleePeerId, principalId: row.remoteAgentId,
        ...(row.confirmedProvider && { provider: row.confirmedProvider }) });
      for (const [i, title] of task.criteria.entries()) {
        const id = criterionId(task.id, i, title);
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

  async function evaluate(input: QualityRequest, paseo: Parameters<typeof runtime.host.capture>[0]) {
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
        const options = gitOptions(cwd);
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
  }
  server.handle(qualityRpc, (input, { paseo }) => evaluate(input, paseo));

  server.handle(changesRpc, async ({ runId, revision, candidateDigest, projectId }, { paseo }) => {
    const tasks = runtime.tasks;
    // The operator selects a reviewed project. Only the current gate can supply commits.
    function current() {
      const run = authorized(runId);
      const snapshot = gates?.snapshot(runId);
      const repo = snapshot?.repositories.find(r => r.projectId === projectId);
      if (!tasks || runtime.tasks !== tasks || run?.revision !== revision || !repo ||
          snapshot?.candidateDigest !== candidateDigest || snapshot.criteria.some(c => c.status === "stale")) denied();
      return { ...repo, scopes: run.tasks.filter(t => t.projectId === projectId).map(t => t.writes ?? []) };
    }
    const { base, head, scopes } = current();
    runtime.host.capture(paseo);
    const cwd = (await runtime.host.listProjects()).find(p => p.projectId === projectId)?.rootPath;
    if (!cwd || !isAbsolute(cwd)) denied();
    const result = await preview(cwd, base, head, scopes).catch(() => {
      throw new MeshError("UNREADY", "Check local Git objects and the preview size limit.");
    });
    current();
    return result;
  });

  server.handle(resultRpc, async ({ runId, revision }, { paseo }) => {
    const tasks = runtime.tasks;
    if (!tasks || authorized(runId)?.revision !== revision) denied();
    const checked = await evaluate({ action: "inspect", runId }, paseo);
    const run = authorized(runId);
    if (!run || run.revision !== revision || tasks !== runtime.tasks) denied();
    const snapshot = "candidateDigest" in checked ? gates?.snapshot(runId) : undefined;
    const current = "candidateDigest" in checked && snapshot && snapshot.stage === "integration" && snapshot.candidateDigest === checked.candidateDigest &&
      snapshot.criteria.every(r => r.status !== "stale") ? snapshot : undefined;
    const criteria = run.tasks.flatMap(task => (task.criteria ?? []).map((title, index) => {
      const key = criterionId(task.id, index, title);
      const check = current?.criteria.find(row => row.id === key);
      const cell = check?.cells.find(c => c.taskId === task.id && c.attemptId === task.meshTaskId);
      const repo = current?.repositories.find(r => r.projectId === task.projectId);
      return { taskId: task.id, projectId: task.projectId, title, attempt: task.meshTaskId, head: repo?.head,
        base: repo?.base, verdict: cell && check ? check.status : "unverified",
        invalidated: check?.invalidated, receipt: cell?.result?.executionId, artifacts: cell?.result?.artifacts ?? [] };
    }));
    const unknown = run.tasks.find(t => t.pendingEffect)?.pendingEffect;
    const open = run.tasks.find(t => t.state !== "completed" || t.stale || t.workBlocked);
    const risks = run.tasks.flatMap(t => {
      const items: string[] = [];
      if (!t.criteria?.length) items.push(t.title + " · Missing criteria");
      if (t.pendingEffect) items.push(t.title + " · Unknown " + t.pendingEffect.kind + " outcome · " + t.pendingEffect.operationId);
      if (t.stale || t.state !== "completed") items.push(t.title + " · " + (t.stale ? "Last status unconfirmed" : t.state));
      if (t.workAtRisk || (t.meshTaskId && t.state !== "completed" && !t.checkpoint?.acknowledgedAt))
        items.push(t.title + " · Work may be missing from the saved copy");
      if (t.checkpoint?.omissions?.length) items.push(t.title + " · Exclusions · " + t.checkpoint.omissions.join(", "));
      return items;
    });
    if (checked.reason) risks.push(checked.reason);
    if (run.cancelRequested) risks.push("Cancellation requested. Confirm the outcome of each active attempt.");
    const verified = !!current?.ready && !unknown && !open && criteria.length > 0 &&
      criteria.every(c => c.verdict === "passed" && !!c.head && !!c.attempt);
    const next = unknown ? "Reconcile the original operation" : open ? "Review " + open.title :
      verified ? "Review release separately" : "Inspect the combined revision and missing checks in Evidence";
    const decisions = (run.leadHistory ?? []).map(entry => "Lead changed from " + entry.previous + " to " + entry.next);
    for (const move of run.placementHistory ?? [])
      decisions.push(move.taskId + " · Reassigned from " + move.from + " to " + move.to + " · " + move.provider);
    if (run.approval) decisions.push("Dispatch · " + run.approval);
    return { runId, revision, goal: run.title, lead: run.lead, candidateDigest: current?.candidateDigest,
      verified, criteria, owner: unknown?.owner ?? open?.currentPeer ?? run.owner, next, risks, decisions,
      attempts: run.tasks.flatMap(task => task.attempts.map(a => ({
        taskId: task.id, id: a.meshTaskId, peer: a.peerId, state: a.state,
      }))), cost: null, releaseAuthorized: false as const };
  });
  return { snapshot(runId: string) {
    if (!authorized(runId)) return;
    if (storeFailed || (loaded && !gates)) unavailable();
    return verified.has(runId) ? gates?.snapshot(runId) : undefined;
  } };
}
