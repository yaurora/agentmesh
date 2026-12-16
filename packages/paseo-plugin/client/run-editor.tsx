import { useState } from "react";
import { usePaseo, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type Peer, workerRpc } from "../shared/discovery";
import { type AssignmentDraft, createRunRpc, dispatchRpc, type Run } from "../shared/events";
import { MultiChoice, options } from "./choices";
import { machineName } from "./machines";

export type Target = { peerId: string; service: string };

export function RunEditor({ host, peers, initial, close }: PluginSurfaceProps & {
  peers: Peer[]; initial: Target; close: (id?: string) => void;
}) {
  const api = usePaseo();
  const inspect = useRpc(workerRpc);
  const create = useRpc(createRunRpc);
  const [lead, chooseLead] = useState("");
  const [title, rename] = useState("");
  const [rows, save] = useState<AssignmentDraft[]>([]);
  const [editing, edit] = useState(true);
  const [row, update] = useState<AssignmentDraft>({ ...initial, title: "", role: "", projectId: "", requires: [] });
  const agents = useQuery({ queryKey: ["agentmesh", host.id, "leads"], retry: false, gcTime: 0,
    queryFn: async () => {
      const choices = [];
      let cursor: string | undefined;
      for (;;) {
        const { entries, pageInfo } = await api.agents.list({ page: { limit: 100, cursor } });
        for (const { agent } of entries) {
          if (!agent.archivedAt && agent.workspaceId && agent.status !== "closed") {
            choices.push({ value: agent.id, label: (agent.title || agent.id) + " · " + agent.provider });
          }
        }
        if (!pageInfo.hasMore) return choices;
        if (!pageInfo.nextCursor || cursor === pageInfo.nextCursor) throw new Error("Invalid agent page.");
        cursor = pageInfo.nextCursor;
      }
    } });
  const machines = peers.filter(p => p.services.some(s => s.type === "mcp"));
  const services = machines.find(p => p.peerId === row.peerId)?.services.filter(s => s.type === "mcp").map(s => s.name) ?? [];
  const available = services.includes(row.service);
  const worker = useQuery({ queryKey: ["agentmesh", host.id, "worker", row.peerId, row.service],
    queryFn: () => inspect({ peerId: row.peerId, service: row.service }), enabled: editing && available, retry: false, gcTime: 0 });
  const info = available && worker.isSuccess ? worker.data : undefined;
  const previous = rows.map((task, i) => ({ label: task.title, value: "task-" + i }));
  const request = useMutation({ mutationFn: () => create({ title, lead, assignments: rows }),
    retry: false, onSuccess: ({ id }) => close(id) });
  const valid = createRunRpc.input.safeParse({ title, lead, assignments: rows }).success;
  return <SettingsCard>
    <SettingsRow label="New team run" hint="Choose a local agent to lead the run. Review and start each task separately." />
    <SettingsInput label="Run name" initialValue={title} onChangeText={rename} error={title.length > 120 ? "Use up to 120 characters." : null} />
    <SettingsSelect label="Lead agent" value={lead} onValueChange={chooseLead}
      options={[{ label: "Choose agent", value: "" }, ...agents.data ?? []]}
      error={agents.isError ? "Could not load agents." : agents.data?.length === 0 ? "Open an agent in a local workspace first." : null} />
    {rows.map((task, i) => <SettingsRow key={i} label={task.title}
      hint={[task.role, task.peerId, task.projectId, task.provider ?? "Host default"].join(" · ")} />)}
    {editing ? <>
      <SettingsSelect label="Machine" value={row.peerId} options={[{ label: "Choose machine", value: "" },
        ...machines.map(p => ({ label: machineName(p) + " · " + p.peerId, value: p.peerId }))]}
        error={!machines.length ? "Discover a machine with a shared Paseo service first." : null}
        onValueChange={peerId => {
          const mcp = machines.find(p => p.peerId === peerId)?.services.filter(s => s.type === "mcp") ?? [];
          update({ ...row, peerId, service: mcp.length === 1 ? mcp[0]!.name : "", projectId: "", provider: undefined });
        }} />
      {services.length > 1 && <SettingsSelect label="Service" value={row.service}
        options={[{ label: "Choose service", value: "" }, ...options(services)]}
        onValueChange={service => update({ ...row, service, projectId: "", provider: undefined })} />}
      {worker.isError && <SettingsAction label="Check the remote service and access policy" actionLabel="Retry"
        onPress={() => void worker.refetch()} />}
      {info && <>
        <SettingsSelect label="Shared project" value={row.projectId} onValueChange={projectId => update({ ...row, projectId })}
          error={!info.allowlistedProjects.length ? "Ask the remote owner to share a project." : null}
          options={[{ label: "Choose project", value: "" }, ...info.allowlistedProjects.map(p => ({ label: p.name, value: p.projectId }))]} />
        <SettingsSelect label="Provider" value={row.provider ?? ""} onValueChange={provider => update({ ...row, provider: provider || undefined })}
          options={[{ label: "Host default", value: "" }, ...options(info.placement?.providers.map(p => p.id) ?? [])]} />
      </>}
      <SettingsInput label="Role" placeholder="Reviewer" initialValue={row.role} onChangeText={role => update({ ...row, role })} />
      <SettingsInput label="Task" placeholder="Review the API changes" initialValue={row.title} onChangeText={title => update({ ...row, title })} />
      {rows.length > 0 && <>
        <SettingsSelect label="Delegated by" value={row.parentId ?? ""} options={[{ value: "", label: "Team lead" }, ...previous]}
          onValueChange={parentId => update({ ...row, parentId: parentId || undefined })} />
        <MultiChoice label="Prerequisites" hint="Can start independently" items={previous}
          selected={row.requires} onChange={requires => update({ ...row, requires })} />
      </>}
      <SettingsAction label="Assignment" actionLabel="Add task"
        error={row.role.length > 120 || row.title.length > 120 ? "Use up to 120 characters per field." : null}
        disabled={!info?.allowlistedProjects.some(p => p.projectId === row.projectId) ||
          !createRunRpc.input.safeParse({ title: "run", lead: "lead", assignments: [row] }).success}
        onPress={() => { save([...rows, row]); edit(false); }} />
      {rows.length > 0 && <SettingsAction label="Discard current assignment" actionLabel="Discard" onPress={() => edit(false)} />}
    </> : <>
      <SettingsAction label="Expand team" actionLabel="Add another task" disabled={request.isPending || rows.length >= 64}
        onPress={() => { update({ ...row, title: "", role: "", requires: [], parentId: undefined }); edit(true); }} />
      <SettingsAction label="Last assignment" actionLabel="Edit" disabled={request.isPending}
        onPress={() => { update(rows.at(-1)!); save(rows.slice(0, -1)); edit(true); }} />
      <SettingsAction label="Save plan without starting work" actionLabel="Create run" disabled={!valid || request.isPending}
        error={request.isError ? "Check the lead, machine access and shared projects before retrying." : null}
        onPress={() => request.mutate()} />
    </>}
    <SettingsAction label="Discard plan" actionLabel="Cancel" disabled={request.isPending} onPress={() => close()} />
  </SettingsCard>;
}

export function StartTask({ run, task }: { run: Run; task: Run["tasks"][number] }) {
  const dispatch = useRpc(dispatchRpc);
  const [prompt, change] = useState(task.title);
  const request = useMutation({ mutationFn: () => dispatch({ runId: run.id, taskId: task.id, revision: run.revision, prompt }), retry: false });
  return <SettingsCard>
    <SettingsInput label="Instructions" initialValue={prompt} onChangeText={change} />
    <SettingsAction label="Start in a new remote worktree" actionLabel="Delegate task"
      disabled={!prompt.trim() || request.isPending || request.isSuccess}
      error={request.isError ? "Check the latest task status, permissions and machine connection." : null}
      onPress={() => request.mutate()} />
  </SettingsCard>;
}
