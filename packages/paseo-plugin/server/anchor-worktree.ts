import { isAbsolute } from "node:path";
import { MeshError, normalizeRepositoryId, restoreMilestoneBundle } from "@agentmesh/core";
import { execCommand } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";
import { isolatedGitArgs, isolatedGitEnv } from "./runtime";

type Runtime = ReturnType<typeof registerBridge>;

export function mapBounded<K, V>(map: Map<K, V>, key: K, value: V, max = 1_024) {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export async function gitIsolated(cwd: string, args: string[]) {
  const result = await execCommand("git", isolatedGitArgs(args), {
    cwd,
    timeout: 10_000,
    env: isolatedGitEnv(),
  });
  return result.stdout;
}

export async function resolveAnchorProjectId(
  runtime: Runtime,
  repoId: string,
  repoMap: Record<string, string>,
) {
  const allowed = runtime.values?.allowedProjectIds ?? [];
  if (Object.hasOwn(repoMap, repoId)) {
    const mapped = repoMap[repoId];
    if (!mapped || !allowed.includes(mapped)) {
      throw new MeshError("FORBIDDEN", "Configured anchor.repoMap target is not in allowedProjectIds.", 403);
    }
    return mapped;
  }
  if (!allowed.length) {
    throw new MeshError("FORBIDDEN", "No allowedProjectIds are configured for Anchor worktrees.", 403);
  }
  const projects = await runtime.host.listProjects();
  const candidates = projects.filter(p => allowed.includes(p.projectId) && p.rootPath && isAbsolute(p.rootPath));
  const matches: string[] = [];
  for (const proj of candidates) {
    const remoteUrl = await gitIsolated(proj.rootPath!, ["remote", "get-url", "origin"])
      .then(out => out.trim(), () => "");
    if (normalizeRepositoryId(remoteUrl) === repoId) matches.push(proj.projectId);
  }
  if (!matches.length) {
    throw new MeshError("FORBIDDEN", `Repository ${repoId} does not match an allowed local project.`, 403);
  }
  if (matches.length > 1) {
    throw new MeshError("CONFLICT", `Repository ${repoId} matches multiple allowed projects; configure anchor.repoMap.`, 409);
  }
  return matches[0]!;
}

export async function prepareIsolatedAnchorWorktree(input: {
  runtime: Runtime;
  repoId: string;
  baseCommit: string;
  attemptId: string;
  repoMap: Record<string, string>;
  resumeBundle?: { bytes: Buffer; baseCommit: string; expectedHeadSha: string; refName: string };
}) {
  const { runtime, repoId, baseCommit, attemptId, repoMap, resumeBundle } = input;
  const projectId = await resolveAnchorProjectId(runtime, repoId, repoMap);
  const ws = await runtime.host.createAnchorWorktree({ projectId, baseCommit, attemptId });
  try {
    if (resumeBundle) {
      await restoreMilestoneBundle(
        ws.cwd,
        resumeBundle.bytes,
        resumeBundle.baseCommit,
        resumeBundle.expectedHeadSha,
        resumeBundle.refName,
      );
      await gitIsolated(ws.cwd, ["checkout", "--detach", resumeBundle.expectedHeadSha]);
    }
    const expectedHead = resumeBundle ? resumeBundle.expectedHeadSha : baseCommit;
    const headSha = (await gitIsolated(ws.cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    if (headSha !== expectedHead) {
      throw new MeshError("INVALID_RESPONSE", "Prepared worktree HEAD does not match expected commit.", 400);
    }
    return {
      projectId,
      workspaceId: ws.workspaceId,
      cwd: ws.cwd,
      worktreeRoot: ws.worktreeRoot,
      headSha,
    };
  } catch (error) {
    await runtime.host.archiveAnchorWorktree({
      workspaceId: ws.workspaceId,
      cwd: ws.cwd,
      projectId,
      attemptId,
    }).catch(() => {});
    throw error;
  }
}
