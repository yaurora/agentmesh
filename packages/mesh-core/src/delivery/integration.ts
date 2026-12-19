import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import type { HostRuntimeAdapter } from "../adapter/host-runtime.js";
import { MeshError } from "../client/errors.js";

const id = z.string().regex(/^[\w-][\w.-]{0,255}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const change = z.strictObject({
  taskId: id, projectId: id, base: sha, head: sha, requires: z.array(id).max(200),
  paths: z.array(z.string().min(1).max(1024)).max(1000),
  current: z.literal(true), verified: z.literal(true), exportAllowed: z.literal(true),
});
function deny(message: string): never {
  throw new MeshError("FORBIDDEN", message, 403);
}

export interface IntegrationHost extends Pick<HostRuntimeAdapter, "listProjects"> {
  /** Re-check the caller's scope, active attempts and required component gates on every call. */
  approvedChanges(runId: string): Promise<unknown>;
}

async function git(cwd: string, args: string[], objects?: string) {
  // Do not run source checkout hooks, credential helpers or project-defined merge drivers.
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_AUTHOR_NAME: "Agent Mesh", GIT_AUTHOR_EMAIL: "agentmesh@localhost",
    GIT_COMMITTER_NAME: "Agent Mesh", GIT_COMMITTER_EMAIL: "agentmesh@localhost",
    ...(objects && { GIT_OBJECT_DIRECTORY: objects }),
  };
  try {
    return (await promisify(execFile)("git", args, { cwd, env, timeout: 30_000 })).stdout;
  } catch (error) {
    if (args[0] === "merge-tree" && (error as { code?: unknown }).code === 1) return "";
    throw new MeshError("UNREADY", "Cannot verify the integration inputs. Check Git and the authorized base commits.");
  }
}

export async function integrateChanges(host: IntegrationHost, runId: string) {
  const read = async () => z.array(change).min(1).max(200).safeParse(await host.approvedChanges(id.parse(runId)));
  const changes = await read();
  if (!changes.success) deny("Require verified current outputs and export permission.");
  const remaining = new Map(changes.data.map(task => [task.taskId, task]));
  if (remaining.size !== changes.data.length) deny("Duplicate integration task.");
  const projects = await host.listProjects();
  const repositories = new Map<string, { projectId: string; base: string; head: string }>();
  const orderedTaskIds: string[] = [];
  // Fresh Git metadata with a private index and the project's immutable objects.
  // merge-tree leaves both the original and integration worktrees unmodified.
  const dir = await mkdtemp(join(tmpdir(), "mesh-integrate-"));
  try {
    await git(dir, ["init", "--quiet", "--template="]);
    while (remaining.size) {
      const taskId = [...remaining.keys()].sort().find(key =>
        remaining.get(key)!.requires.every(req => orderedTaskIds.includes(req)));
      if (!taskId) deny("Missing integration prerequisite or dependency cycle.");
      const task = remaining.get(taskId)!;
      const { projectId, base, head } = task;
      const project = projects.find(p => p.projectId === projectId);
      if (!project || !isAbsolute(project.rootPath)) deny("Check project mapping.");
      const repo = repositories.get(projectId) ?? { projectId, base, head: base };
      if (base !== repo.base) deny("Integration bases differ.");
      const objects = (await git(project.rootPath, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trimEnd();
      if (!isAbsolute(objects)) deny("Check project mapping.");
      await git(dir, ["merge-base", "--is-ancestor", base, head], objects);
      const files = await git(dir, ["diff", "--no-renames", "--name-only", "-z", base, head], objects);
      if (files.split("\0").some(path => path && !task.paths.some(scope => path === scope || path.startsWith(scope + "/")))) deny("Undeclared write in task " + taskId);
      const tree = (await git(dir, ["merge-tree", "--write-tree", repo.head, head], objects)).trim();
      if (!tree) deny("Integration conflict between tasks " + [...orderedTaskIds, taskId].join(", ").slice(-400));
      repo.head = sha.parse((await git(dir, ["commit-tree", sha.parse(tree), "-p", repo.head,
        "-p", head, "-m", "Integrate " + taskId], objects)).trim());
      repositories.set(projectId, repo);
      orderedTaskIds.push(taskId);
      remaining.delete(taskId);
    }
    const current = await read();
    if (!current.success || !isDeepStrictEqual(current.data, changes.data))
      deny("The target or approved changes changed during integration. Review the current revision.");
    return { repositories: [...repositories.values()], orderedTaskIds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
