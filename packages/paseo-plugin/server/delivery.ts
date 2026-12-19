import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { checkDraft, confirmSource, inspectMilestones, milestoneSource, recommendWorkers, type TeamPlan } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";
import { deliveryRpc, draftMilestonesRpc, linkSourceRpc } from "../shared/delivery";
import { projectTeams } from "./teams";

type Runtime = ReturnType<typeof registerBridge>;
type Scope = { projectId: string; workspaceId: string };

async function scan(runtime: Runtime, { projectId, workspaceId }: Scope) {
  const tasks = runtime.tasks;
  if (!tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Project access unavailable.");
  const project = (await runtime.host.listProjects()).find(p => p.projectId === projectId);
  const workspace = (await runtime.host.listWorkspaces({ projectId })).find(w => w.workspaceId === workspaceId && w.projectId === projectId);
  if (!project?.rootPath || !isAbsolute(project.rootPath) || !workspace?.cwd || !isAbsolute(workspace.cwd))
    throw new Error("Workspace is not bound to this repository.");
  const file = join(runtime.dataDir, "milestones-" + createHash("sha256").update(projectId).digest("hex") + ".json");
  const stat = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (stat && (!stat.isFile() || stat.size > 2_000_000)) throw new Error("Invalid milestone history.");
  const history = stat ? milestoneSource.array().parse(JSON.parse(await readFile(file, "utf8"))) : [];
  const mappings = [...new Set(history.map(m => m.id))].sort().map(id => history.find(m => m.id === id)!);
  const result = await inspectMilestones(workspace.cwd, mappings, project.rootPath);
  if (tasks !== runtime.tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Project access changed.");
  return { result, history, file, root: workspace.cwd, project: project.name };
}

export async function validateDraft(runtime: Runtime, scope: Scope, fingerprint: string, ids: string[]) {
  const { result, root } = await scan(runtime, scope);
  if (result.fingerprint !== fingerprint) throw new Error("Repository changed. Review the new scan.");
  return checkDraft(root, result, ids);
}

export function registerDelivery(server: PluginServerContext, runtime: Runtime) {
  server.handle(deliveryRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const { result, history, project } = await scan(runtime, input);
    return { ...result, history, project };
  });
  let writes = Promise.resolve();
  server.handle(linkSourceRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const write = writes.then(async () => {
      const { result, history, file } = await scan(runtime, input);
      if (result.fingerprint !== input.fingerprint) throw new Error("Repository changed. Review the new scan.");
      const source = confirmSource(result, input.id, input.path, input.lines);
      const next = JSON.stringify([source, ...history]);
      if (Buffer.byteLength(next) > 2_000_000) throw new Error("Milestone history limit reached.");
      const temp = file + "." + randomUUID();
      try {
        await writeFile(temp, next, { mode: 0o600, flag: "wx" });
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
    });
    writes = write.catch(() => {});
    await write;
    return { saved: true };
  });
  server.handle(draftMilestonesRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const { tasks, client, machines } = runtime;
    const { projectId, workspaceId, ids, fingerprint, lead } = input;
    const { result, root } = await scan(runtime, input);
    if (result.fingerprint !== fingerprint) throw new Error("Repository changed. Review the new scan.");
    const paths = await checkDraft(root, result, ids);
    const team = projectTeams(await runtime.ensureTeamState()).teams.find(t => t.id === input.teamId && t.revision === input.revision);
    if (!team || !tasks || !client || !machines) throw new Error("Refresh team and machine access.");
    if (team.repositories.length && (!result.repositoryId || !team.repositories.includes(result.repositoryId)))
      throw new Error("This team is assigned to a different repository.");
    const agent = (await paseo.agents.ref(lead).refresh())?.agent;
    if (agent?.id !== lead || agent.workspaceId !== workspaceId || agent.archivedAt || agent.status === "closed")
      throw new Error("Select an active lead in this workspace.");
    const members: TeamPlan["members"] = [];
    const assignments: TeamPlan["tasks"] = [];
    for (const [index, id] of ids.entries()) {
      const person = team.members[index % team.members.length]!;
      const placement = person.placement;
      const required = [...new Set([...team.defaultTools, ...person.requiredTools])];
      const skills = [...new Set([...team.defaultSkills, ...person.requiredSkills])];
      const ranked = await recommendWorkers(client, {
        projectId, baseCommit: result.revision, runtime: "paseo", tools: required,
        ...(placement.kind === "auto" && placement.os && { labels: { os: placement.os } }),
      }, (local, peer) => {
        const member = machines.list(local).find(m => m.peerId === peer);
        return machines.admits(peer) && !machines.blocksDispatch(peer, projectId) &&
          (placement.kind !== "pinned" || placement.machines.includes(peer)) &&
          skills.every(skill => member?.skills?.includes(skill));
      });
      const worker = ranked.workers.find(w => (!person.providerChoices.length || person.providerChoices.some(p => p.provider === w.provider)) &&
        (w.freeSlots === null || w.freeSlots > 0));
      if (!worker) throw new Error("No eligible worker for " + person.name + ". Check project access, tools and revision.");
      const taskId = id;
      members.push({ id: taskId, role: (person.role ? person.name + " · " + person.role : person.name).slice(0, 120), peerId: worker.peerId, provider: worker.provider, service: ranked.service });
      assignments.push({ id: taskId, title: "Draft " + paths[index], memberId: taskId, projectId, baseCommit: result.revision,
        writes: [paths[index]!], requires: [], criteria: ["Create only " + paths[index] + " as an unapproved draft. Never overwrite, merge, push or publish."] });
    }
    if (tasks !== runtime.tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Mesh changed. Review the team again.");
    const digest = createHash("sha256").update(JSON.stringify([input, members, assignments])).digest("hex");
    const plan = await tasks.plan(lead, {
      title: ("Draft deliverables · " + team.name).slice(0, 120), members, tasks: assignments,
      schedule: { source: ("Delivery · " + team.name).slice(0, 120), digest, maxParallel: 1,
        delivery: { fingerprint, teamId: team.id, revision: team.revision },
        requirements: assignments.map(a => ({ id: a.id, text: a.title, criteria: a.criteria! })) },
    }, workspaceId);
    return { runId: plan.id };
  });
}
