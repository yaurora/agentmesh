import { useState, type ReactNode } from "react";
import { usePaseo, useRpc, useWorkspaceLayout, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { deliveryRpc, draftMilestonesRpc, linkSourceRpc, reviewMilestoneRpc, specialist, type DeliveryScan } from "../shared/delivery";
import { teamsListRpc } from "../shared/teams";
import { PulseButton } from "./pulse";

type Props = PluginWorkspacePanelProps & { projectId: string; children: ReactNode; work: (item: Item, fingerprint: string) => { active?: string; details: ReactNode } };
type ReviewProps = Props & { scan: DeliveryScan; refresh: () => void; busy: boolean };
const scope = ({ workspaceId, projectId }: Props) => ({ workspaceId, projectId });

export function Delivery(props: Props) {
  const read = useRpc(deliveryRpc);
  const { host, theme, workspaceId, projectId } = props;
  const query = useQuery({
    queryKey: ["agentmesh", host.id, deliveryRpc.name, projectId, workspaceId],
    queryFn: () => read(scope(props)), retry: false, gcTime: 0, refetchInterval: 30000,
  });
  const refresh = () => void query.refetch();
  if (!query.isSuccess) return <View style={{ gap: 8 }}>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
      {query.isPending ? "Checking repository…" : "Scan unavailable. Check project access, Git revision and the delivery standard."}
    </Text>
    {query.isError && <PulseButton theme={theme} label="Retry scan" onPress={refresh} />}
  </View>;
  return <Milestones {...props} scan={query.data} refresh={refresh} busy={query.isFetching}
    key={JSON.stringify([host.id, projectId, workspaceId, query.data.fingerprint])} />;
}

type Item = DeliveryScan["items"][number];

function needsAttention(item: Item) {
  return item.issues.length > 0 || item.state === "missing" || item.state === "review" ||
    item.review?.decision === "failed" || item.review?.decision === "changes-requested";
}

function milestoneStatus(item: Item) {
  if (item.state === "missing") return "Missing";
  if (item.issues.length) return "Check";
  if (item.review) return item.verdict;
  return { linked: "Linked", present: "Present", review: "Review" }[item.state];
}

function Milestones(props: ReviewProps) {
  const { theme, scan, refresh, busy, workspaceId } = props;
  const { colors, fontSize } = theme;
  const layout = useWorkspaceLayout(workspaceId);
  const [expanded, expand] = useState("");
  const [editing, edit] = useState(false);
  const [path, choose] = useState("");
  const [lines, select] = useState<number[]>([]);
  const [drafting, draft] = useState(false);
  const link = useRpc(linkSourceRpc);
  const save = useMutation({ mutationFn: () => link({ ...scope(props), fingerprint: scan.fingerprint, id: expanded, path, lines }),
    retry: false, onSuccess: () => { edit(false); refresh(); } });
  const title = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const small = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6 };
  const selected = scan.documents.find(doc => doc.path === path);
  const attention = scan.items.filter(needsAttention).length;
  const accepted = scan.items.filter(i => i.review?.decision === "approved" || i.review?.decision === "passed").length;
  let summary = "Review pending";
  let color = colors.foreground;
  if (scan.ready) {
    summary = "Standard met";
    color = colors.statusSuccess;
  } else if (attention) {
    summary = attention + (attention === 1 ? " needs attention" : " need attention");
    color = colors.statusWarning;
  }
  const choices = scan.items.filter(i => i.state !== "review");
  return <View style={{ gap: 10 }}>
    <View style={row}>
      <Text accessibilityRole="header" style={{ ...title, flexGrow: 1 }}>Milestones</Text>
      <PulseButton theme={theme} compact label={busy ? "Scanning…" : "Refresh"} disabled={busy} onPress={refresh} />
    </View>
    <View style={{ gap: 5, padding: 12, borderRadius: 10, backgroundColor: colors.surface1 }}>
      <Text style={{ ...title, color }}>{summary}</Text>
      <Text style={small}>{scan.custom ? "Project standard" : "Reference standard"} · {accepted} of {scan.items.length} accepted</Text>
      {scan.dirty && <Text style={small}>Commit local changes before recording decisions or assigning work.</Text>}
      {scan.standardPath && <Pressable accessibilityRole="button" accessibilityLabel="Open project standard" onPress={() =>
        layout.open({ panelId: "paseo/file", params: { path: scan.standardPath } })}>
        <Text style={{ ...small, color: colors.accent }}>Open project standard</Text>
      </Pressable>}
    </View>
    <Text selectable style={small}>{scan.revision.slice(0, 12)} · Scanned {new Date(scan.scannedAt).toLocaleTimeString()}</Text>
    {drafting ? <Draft {...props} close={() => draft(false)} /> : <>
    {scan.items.map(item => {
      const open = item.id === expanded;
      const work = props.work(item, scan.fingerprint);
      return <View key={item.id} style={{ gap: 8, paddingBottom: open ? 10 : 0, borderBottomWidth: 1, borderColor: colors.border }}>
        <Pressable accessibilityRole="button" accessibilityLabel={item.name} accessibilityState={{ expanded: open }}
          onPress={() => { expand(open ? "" : item.id); edit(false); save.reset(); }}
          style={{ ...row, minHeight: 48 }}>
          <Text style={{ ...title, flexGrow: 1, flexShrink: 1 }}>{open ? "⌄" : "›"}  {item.name}</Text>
          <Text style={{ ...small, color: work.active ? colors.accent : needsAttention(item) ? colors.statusWarning : colors.foregroundMuted }}>{work.active ?? milestoneStatus(item)}</Text>
        </Pressable>
        {open && <>
          {work.details}
          {work.active && <Text style={small}>Repository · {milestoneStatus(item)}</Text>}
          <Text style={small}>{item.role} · {item.verdict}</Text>
          {item.issues.map((issue, index) => <Text key={index} style={{ ...small, color: colors.statusWarning }}>{issue}</Text>)}
          {item.criteria.map((criterion, index) => <Text key={index} style={small}>{criterion}</Text>)}
          {!!item.dependsOn.length && <Text style={small}>Depends on · {item.dependsOn.map(id => scan.items.find(i => i.id === id)?.name).join(", ")}</Text>}
          {item.traces.map(trace => <Text key={trace.id} style={small}>{trace.id} · {trace.implementation.length} code {trace.implementation.length === 1 ? "file" : "files"} · {trace.tests.length} {trace.tests.length === 1 ? "test" : "tests"}</Text>)}
          {[...new Set([...item.implementation, ...item.traces.flatMap(t => t.tests)])].filter(path => !item.sources.some(s => s.path === path)).map(path =>
            <Pressable key={path} accessibilityRole="button" accessibilityLabel={path} disabled={busy}
              onPress={() => layout.open({ panelId: "paseo/file", params: { path } })} style={{ minHeight: 36, justifyContent: "center" }}>
              <Text style={{ ...small, color: colors.accent }}>{path}</Text>
            </Pressable>)}
          {item.review && <Text selectable style={small}>{item.review.note}</Text>}
          {item.previousReview && !item.review && <Text style={small}>Earlier decision at {item.previousReview.revision.slice(0, 10)} no longer applies.</Text>}
          {item.sources.slice(0, 12).map(source => <View key={source.path} style={{ gap: 3 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={source.path} disabled={busy} style={{ minHeight: 44, justifyContent: "center" }}
              onPress={() => layout.open({ panelId: "paseo/file", params: { path: source.path,
                ...(source.lines[0] && { lineStart: source.lines[0] }) } })}>
              <Text style={{ ...small, color: colors.accent }}>{source.path}</Text>
            </Pressable>
            {source.lines.map(line => <Text key={line} style={small}>L{line} · {scan.documents.find(d => d.path === source.path)?.headings.find(h => h.line === line)?.title}</Text>)}
          </View>)}
          {item.sources.length > 12 && <Text style={small}>{item.sources.length - 12} more files</Text>}
          {scan.history.filter(m => m.id === item.id).slice(0, 5).map((m, i) =>
            <Text key={i} style={small}>Linked at {m.revision.slice(0, 10)} · {m.path}</Text>)}
          {!editing && !scan.dirty && (item.state === "linked" || item.state === "present") &&
            <Decision {...props} item={item} />}
          {item.kind !== "tests" && <PulseButton theme={theme} label={editing ? "Cancel" : item.previous ? "Change source" : "Link source"}
            onPress={() => { edit(!editing); choose(item.sources[0]?.path ?? ""); select(item.sources[0]?.lines ?? []); }} />}
          {editing && <>
            <TextInput accessibilityLabel="Repository path" placeholder="Find a document" value={path}
              onChangeText={value => { choose(value); select([]); }}
              style={{ ...small, color: colors.foreground, padding: 10, backgroundColor: colors.surface2, borderRadius: 8 }} />
            {!selected && scan.documents.filter(doc => doc.path.toLowerCase().includes(path.toLowerCase())).slice(0, 10).map(doc =>
              <PulseButton key={doc.path} theme={theme} compact label={doc.path} onPress={() => choose(doc.path)} />)}
            {selected && <Text style={small}>Choose sections or leave blank for the whole file.</Text>}
            {selected?.headings.map(h => <PulseButton theme={theme} key={h.line} compact selected={lines.includes(h.line)}
              label={"L" + h.line + " · " + h.title} onPress={() => select(lines.includes(h.line) ? lines.filter(l => l !== h.line) : [...lines, h.line])} />)}
            <PulseButton theme={theme} primary label="Confirm source" disabled={!selected || busy || save.isPending} onPress={() => save.mutate()} />
            {save.isError && <Text style={small}>Could not link this source. Refresh and review the revision.</Text>}
          </>}
        </>}
      </View>;
    })}
    {!!choices.length && <PulseButton theme={theme} compact disabled={scan.dirty || busy} label="Plan team work"
      onPress={() => draft(true)} />}
    </>}
    {props.children}
  </View>;
}

function Decision({ item, scan, projectId, workspaceId, theme, refresh, busy }: ReviewProps & { item: DeliveryScan["items"][number] }) {
  const [open, toggle] = useState(false);
  const [note, write] = useState("");
  const save = useRpc(reviewMilestoneRpc);
  const record = useMutation({
    mutationFn: (decision: NonNullable<typeof item.review>["decision"]) =>
      save({ projectId, workspaceId, fingerprint: scan.fingerprint, id: item.id, decision, note }),
    retry: false, onSuccess: () => { toggle(false); write(""); refresh(); },
  });
  const tests = item.kind === "tests";
  const disabled = busy || record.isPending || !note.trim();
  return <View style={{ gap: 8 }}>
    <PulseButton theme={theme} compact label={open ? "Cancel review" : tests ? "Record test result" : "Record review"}
      disabled={record.isPending} onPress={() => { toggle(!open); record.reset(); }} />
    {open && <>
      <Text style={{ color: theme.colors.foregroundMuted }}>{tests ? "Report a result for this commit. This does not run the tests." : "Review the criteria and cite supporting evidence."}</Text>
      <TextInput accessibilityLabel="Review evidence" value={note} maxLength={500} onChangeText={write}
        placeholder={tests ? "Test run or report reference" : "Evidence or required changes"}
        style={{ color: theme.colors.foreground, padding: 10, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8 }} />
      <PulseButton theme={theme} compact label={tests ? "Report pass" : "Approve document"} disabled={disabled}
        onPress={() => record.mutate(tests ? "passed" : "approved")} />
      <PulseButton theme={theme} compact label={tests ? "Report failure" : "Request changes"} disabled={disabled}
        onPress={() => record.mutate(tests ? "failed" : "changes-requested")} />
      {record.isError && <Text style={{ color: theme.colors.statusWarning }}>Could not save. Refresh and check the revision.</Text>}
    </>}
  </View>;
}

function Draft(props: ReviewProps & { close: () => void }) {
  const { theme, scan, host, workspaceId, busy } = props;
  const api = usePaseo();
  const [ids, pick] = useState<string[]>([]);
  const [selected, choose] = useState("");
  const [lead, assign] = useState("");
  const teams = useRpc(teamsListRpc);
  const plan = useRpc(draftMilestonesRpc);
  const options = useQuery({ queryKey: ["agentmesh", host.id, "draft-team", workspaceId], retry: false, gcTime: 0,
    queryFn: async () => {
      const list = await teams({});
      const leads = [];
      let cursor: string | undefined;
      for (;;) {
        const { entries, pageInfo } = await api.agents.list({ page: { limit: 100, cursor } });
        for (const { agent } of entries) {
          if (agent.workspaceId === workspaceId && !agent.archivedAt && agent.status !== "closed") leads.push(agent);
        }
        if (!pageInfo.hasMore) return { teams: list.teams, leads };
        if (!pageInfo.nextCursor || cursor === pageInfo.nextCursor) throw new Error("Invalid agent page.");
        cursor = pageInfo.nextCursor;
      }
    } });
  const team = options.data?.teams.find(t => t.id === selected);
  const choices = scan.items.filter(item => item.state !== "review").map(item => {
    const review = item.state !== "missing";
    const owner = team && specialist(team.members, item.role);
    let assignment = item.role;
    if (team) assignment = owner ? owner.name + " · " + item.role : "Needs a specialist · " + item.role;
    return { id: review ? item.reviewTask.id : item.id, name: (review ? "Review " : "Draft ") + item.name,
      path: review ? item.reviewTask.path : item.destination, assignment, owner };
  });
  const selectedWork = choices.filter(item => ids.includes(item.id));
  const create = useMutation({ mutationFn: async () => {
    if (!team) throw new Error("Select a team.");
    return plan({ ...scope(props), fingerprint: scan.fingerprint, ids, teamId: team.id, revision: team.revision, lead });
  }, retry: false });
  const small = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  const back = <PulseButton theme={theme} compact icon="ArrowLeft" label="Back to milestones" disabled={create.isPending} onPress={props.close} />;
  if (create.data) return <View style={{ gap: 8 }}>{back}<PulseButton theme={theme} primary label="Review plan in Teams"
    onPress={() => props.openScreen({ screenId: "mesh", params: { view: "teams", runId: create.data.runId } })} /></View>;
  return <View style={{ gap: 8 }}>
    {back}
    <Text style={small}>Team</Text>
    {options.data?.teams.map(t => <PulseButton theme={theme} key={t.id} label={t.name} disabled={create.isPending} selected={selected === t.id} onPress={() => choose(t.id)} />)}
    <Text style={small}>Lead in this workspace</Text>
    {options.data?.leads.map(a => <PulseButton theme={theme} key={a.id} label={a.title || a.id} disabled={create.isPending} selected={lead === a.id} onPress={() => assign(a.id)} />)}
    {options.isError && <Text style={small}>Unable to verify team access.</Text>}
    {options.data && (!options.data.teams.length || !options.data.leads.length) && <Text style={small}>Set up a team and open an agent in this workspace first.</Text>}
    <Text style={small}>Select drafts or reviews · {ids.length} selected</Text>
    {choices.map(item => <View key={item.id} style={{ gap: 5, marginBottom: 6 }}>
      <PulseButton theme={theme} label={item.name} selected={ids.includes(item.id)} disabled={create.isPending}
        onPress={() => pick(ids.includes(item.id) ? ids.filter(id => id !== item.id) : [...ids, item.id])} />
      {ids.includes(item.id) && <>
        <Text style={{ ...small, color: !team || item.owner ? theme.colors.foreground : theme.colors.statusWarning }}>
          {item.assignment}
        </Text>
        <Text style={small}>{item.path}</Text>
      </>}
    </View>)}
    <Text style={small}>Reviews propose edits in separate reports. Drafts create missing files only. Approve the plan before any worker starts.</Text>
    <PulseButton theme={theme} primary label="Prepare team plan"
      disabled={busy || scan.dirty || !team || !lead || !ids.length || create.isPending || selectedWork.some(item => !item.owner)}
      onPress={() => create.mutate()} />
    {create.isError && <Text style={small}>Plan blocked. Check the revision, project access and eligible workers.</Text>}
  </View>;
}
