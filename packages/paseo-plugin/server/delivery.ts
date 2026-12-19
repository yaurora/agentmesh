import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { checkDraft, confirmSource, inspectMilestones, milestoneSource, recommendWorkers, type TeamPlan } from "@agentmesh/core";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { registerBridge } from "./bridge";
import { deliveryWorkspaceRpc, deliveryRpc, draftMilestonesRpc, linkSourceRpc, reviewRecord, reviewMilestoneRpc, specialist } from "../shared/delivery";
import { projectTeams } from "./teams";
import type { PersistentTeam } from "../shared/teams";

type Runtime = ReturnType<typeof registerBridge>;
type Scope = { projectId: string; workspaceId: string };

async function readRecords(path: string) {
  const stat = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (stat && (!stat.isFile() || stat.size > 2_000_000)) throw new Error("Invalid milestone history.");
  return stat ? JSON.parse(await readFile(path, "utf8")) as unknown : [];
}

async function saveRecords(file: string, records: unknown[]) {
  const next = JSON.stringify(records);
  if (Buffer.byteLength(next) > 2_000_000) throw new Error("Milestone history limit reached.");
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, next, { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

async function projectWorkspaces(runtime: Runtime, projectId: string) {
  const tasks = runtime.tasks;
  if (!tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Project access unavailable.");
  const workspaces = (await runtime.host.listWorkspaces({ projectId })).filter(w => w.projectId === projectId);
  if (tasks !== runtime.tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Project access changed.");
  return { tasks, workspaces };
}

async function scan(runtime: Runtime, { projectId, workspaceId }: Scope) {
  const { tasks, workspaces } = await projectWorkspaces(runtime, projectId);
  const project = (await runtime.host.listProjects()).find(p => p.projectId === projectId);
  const workspace = workspaces.find(w => w.workspaceId === workspaceId);
  if (!project?.rootPath || !isAbsolute(project.rootPath) || !workspace?.cwd || !isAbsolute(workspace.cwd))
    throw new Error("Workspace is not bound to this repository.");
  const file = join(runtime.dataDir, "milestones-" + createHash("sha256").update(projectId).digest("hex") + ".json");
  const history = milestoneSource.array().parse(await readRecords(file));
  const reviews = reviewRecord.array().parse(await readRecords(file + ".reviews"));
  const mappings = [...new Set(history.map(m => m.id))].sort().map(id => history.find(m => m.id === id)!);
  const result = await inspectMilestones(workspace.cwd, mappings, project.rootPath, reviews);
  if (tasks !== runtime.tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Project access changed.");
  return { result, history, reviews, file, root: workspace.cwd, project: project.name };
}

export function deliveryAssignment(team: PersistentTeam, scan: Awaited<ReturnType<typeof inspectMilestones>>, id: string) {
  const item = scan.items.find(i => i.id === id || i.reviewTask.id === id);
  if (!item) throw new Error("Deliverable no longer exists.");
  const person = specialist(team.members, item.role);
  if (!person) throw new Error("Assign a team member with role or skill " + item.role + ".");
  const placement = person.placement;
  const skills = [...new Set([...team.defaultSkills, ...person.requiredSkills])];
  function eligible(peer: string, available: readonly string[] = []) {
    return (placement.kind !== "pinned" || placement.machines.includes(peer)) && skills.every(skill => available.includes(skill));
  }
  return { item, person, placement, eligible };
}

export async function validateDraft(runtime: Runtime, scope: Scope, fingerprint: string, ids: string[]) {
  const { result, root } = await scan(runtime, scope);
  if (result.fingerprint !== fingerprint) throw new Error("Repository changed. Review the new scan.");
  const paths = await checkDraft(root, result, ids);
  return { result, paths };
}

export function registerDelivery(server: PluginServerContext, runtime: Runtime) {
  server.handle(deliveryWorkspaceRpc, async ({ projectId, preferred }, { paseo }) => {
    runtime.host.capture(paseo);
    const { workspaces } = await projectWorkspaces(runtime, projectId);
    // A multi-project run can originate in another project. Only a unique destination is unambiguous.
    const match = workspaces.find(w => w.workspaceId === preferred) ?? (workspaces.length === 1 ? workspaces[0] : undefined);
    return match ? { workspaceId: match.workspaceId } : {};
  });
  server.handle(deliveryRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const { result, history, project, reviews } = await scan(runtime, input);
    const labels = { approved: "Approved", "changes-requested": "Changes requested", passed: "Reported pass", failed: "Reported failure" };
    const items = result.items.map(item => {
      const review = reviews.find(r => r.id === item.id && r.fingerprint === result.fingerprint);
      const previousReview = reviews.find(r => r.id === item.id && r.fingerprint !== result.fingerprint);
      return { ...item, verdict: review ? labels[review.decision] : item.verdict, review, previousReview };
    });
    const ready = !result.dirty && items.every(item => !item.issues.length &&
      item.review?.decision === (item.kind === "tests" ? "passed" : "approved"));
    return { ...result, items, history, project, ready };
  });
  let writes = Promise.resolve();
  server.handle(linkSourceRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const write = writes.then(async () => {
      const { result, history, file, root } = await scan(runtime, input);
      if (result.fingerprint !== input.fingerprint) throw new Error("Repository changed. Review the new scan.");
      const source = confirmSource(result, input.id, input.path, input.lines);
      // Baseline the selected sections, not the scanner's earlier suggestions.
      const linked = await inspectMilestones(root, [source]);
      const item = linked.items.find(i => i.id === source.id);
      if (linked.revision !== result.revision || item?.state !== "linked" || !runtime.meshProjects.includes(input.projectId))
        throw new Error("Source changed. Refresh the scan.");
      await saveRecords(file, [{ ...source, evidence: item.evidence }, ...history]);
    });
    writes = write.catch(() => {});
    await write;
    return { saved: true };
  });
  server.handle(reviewMilestoneRpc, async (input, { paseo }) => {
    runtime.host.capture(paseo);
    const write = writes.then(async () => {
      const { result, reviews, file } = await scan(runtime, input);
      const { fingerprint, id, decision, note } = input;
      if (result.fingerprint !== fingerprint || result.dirty) throw new Error("Repository changed. Review a clean revision.");
      const item = result.items.find(m => m.id === id);
      if (!item || !["linked", "present"].includes(item.state) || (item.kind === "tests") !== ["passed", "failed"].includes(decision))
        throw new Error("Confirm the current evidence and decision type first.");
      const record = reviewRecord.parse({ fingerprint, id, decision, note, evidence: item.evidence, revision: result.revision, at: Date.now() });
      await saveRecords(file + ".reviews", [record, ...reviews]);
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
      const { item, person, placement, eligible } = deliveryAssignment(team, result, id);
      const review = item.reviewTask.id === id;
      const required = [...new Set([...team.defaultTools, ...person.requiredTools])];
      const ranked = await recommendWorkers(client, {
        projectId, baseCommit: result.revision, runtime: "paseo", tools: required,
        ...(placement.kind === "auto" && placement.os && { labels: { os: placement.os } }),
      }, (local, peer) => {
        const member = machines.list(local).find(m => m.peerId === peer);
        return machines.admits(peer) && !machines.blocksDispatch(peer, projectId) &&
          eligible(peer, member?.skills);
      });
      const worker = ranked.workers.find(w => (!person.providerChoices.length || person.providerChoices.some(p => p.provider === w.provider)) &&
        (w.freeSlots === null || w.freeSlots > 0));
      if (!worker) throw new Error("No eligible worker for " + person.name + ". Check project access, tools and revision.");
      const taskId = id;
      members.push({ id: taskId, rosterId: person.id, role: (person.role ? person.name + " · " + person.role : person.name).slice(0, 120), peerId: worker.peerId, provider: worker.provider, service: ranked.service });
      assignments.push({ id: taskId, title: review ? "Review " + item.name : "Draft " + paths[index], memberId: taskId, projectId, baseCommit: result.revision,
        writes: [paths[index]!], requires: [], criteria: [
          review ? "Compare requirements, implementation and tests. Propose a patch in the review report only." :
            "Create only the missing deliverable as an unapproved draft.",
          "Preserve existing files. Never merge, push or publish.", ...item.criteria,
        ] });
    }
    if (tasks !== runtime.tasks || !runtime.meshProjects.includes(projectId)) throw new Error("Mesh changed. Review the team again.");
    const digest = createHash("sha256").update(JSON.stringify([input, members, assignments])).digest("hex");
    const plan = await tasks.plan(lead, {
      title: ("Delivery · " + team.name).slice(0, 120), members, tasks: assignments,
      schedule: { source: ("Delivery · " + team.name).slice(0, 120), digest, maxParallel: 1,
        delivery: { fingerprint, teamId: team.id, leadMemberId: team.leadMemberId, revision: team.revision },
        requirements: assignments.map(a => ({ id: a.id, text: a.title, criteria: a.criteria! })) },
    }, workspaceId);
    return { runId: plan.id };
  });
}
