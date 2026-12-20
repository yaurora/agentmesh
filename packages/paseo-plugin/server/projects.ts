import { mkdir, realpath, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { normalizeRepositoryId } from "@agentmesh/core";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import { bindProjectRpc, projectAccessRpc, repositoryRpc } from "../shared/projects";
import type { registerBridge } from "./bridge";
import { isolatedGitEnv } from "./runtime";

async function inspect(path: string) {
  const cwd = await realpath(path);
  const git = (args: string[]) => execCommand("git", args, { cwd, env: isolatedGitEnv(), timeout: 5000 })
    .then(r => r.stdout.trim());
  const root = await git(["rev-parse", "--show-toplevel"]).catch(() => "");
  if (!root || await realpath(root) !== cwd) throw new Error("Choose the root of a Git repository.");
  const [remote, branch] = await Promise.all([
    git(["config", "--get", "remote.origin.url"]).then(normalizeRepositoryId, () => undefined),
    git(["symbolic-ref", "--short", "HEAD"]).catch(() => undefined),
  ]);
  return { path: cwd, remote, branch };
}

export function registerProjects(server: PluginServerContext, runtime: ReturnType<typeof registerBridge>) {
  server.handle(bindProjectRpc, async (input, { paseo }) => {
    const path = input.path.startsWith("~/") ? join(homedir(), input.path.slice(2)) : input.path;
    if (!isAbsolute(path)) throw new Error("Enter an absolute path on this machine.");
    const cwd = resolve(path);
    if (input.action !== "link") {
      await mkdir(cwd).catch(() => { throw new Error("Choose a new folder in an existing writable directory."); });
      const clone = input.action === "clone";
      const args = clone ? ["clone", "--no-recurse-submodules", "--", input.url, cwd] : ["init", "--", cwd];
      await execCommand("git", args, {
        cwd, timeout: clone ? 120000 : 5000, env: { ...isolatedGitEnv(), GIT_ALLOW_PROTOCOL: clone ? "https" : "" },
      }).catch(async () => {
        // Remove only the empty directory created above. Never delete a partial checkout.
        const empty = await rmdir(cwd).then(() => true, () => false);
        throw new Error(empty ? "Git operation failed. Check repository access and retry." :
          "Git operation failed. Inspect the destination before retrying.");
      });
    }
    const repo = await inspect(cwd);
    const workspace = await paseo.workspaces.open(repo.path);
    const { projects } = await paseo.projects.list();
    const project = projects.find(p => p.projectId === workspace.projectId);
    if (!project?.projectRootPath || await realpath(project.projectRootPath) !== repo.path) {
      throw new Error("Paseo could not confirm this project. Retry by linking its local folder.");
    }
    return { ...repo, projectId: project.projectId, name: project.projectCustomName ?? project.projectDisplayName };
  });

  server.handle(repositoryRpc, async ({ projectId }, { paseo }) => {
    if (!runtime.values?.allowedProjectIds.includes(projectId)) throw new Error("Project is not bound.");
    const { projects } = await paseo.projects.list();
    const project = projects.find(p => p.projectId === projectId);
    if (!project?.projectRootPath) throw new Error("Local repository unavailable.");
    return { ...await inspect(project.projectRootPath), projectId, name: project.projectCustomName ?? project.projectDisplayName };
  });

  server.handle(projectAccessRpc, async ({ local, projectId, edits }) => {
    if (!runtime.machines) throw new Error("Connect to the mesh before editing access.");
    await runtime.machines.setProjectAccess(local, projectId, edits);
    return { ok: true as const };
  });
}
