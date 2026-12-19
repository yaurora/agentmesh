import { useState, type ReactNode } from "react";
import { usePaseo, useRpc, useWorkspaceLayout, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { deliveryRpc, draftMilestonesRpc, linkSourceRpc, type DeliveryScan } from "../shared/delivery";
import { teamsListRpc } from "../shared/teams";
import { PulseButton } from "./pulse";

type Props = PluginWorkspacePanelProps & { projectId: string; children: ReactNode };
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
      {query.isPending ? "Checking repository…" : "Scan unavailable. Check the workspace, project access and Git revision."}
    </Text>
    {query.isError && <PulseButton theme={theme} label="Retry scan" onPress={refresh} />}
  </View>;
  return <Milestones {...props} scan={query.data} refresh={refresh} busy={query.isFetching}
    key={JSON.stringify([host.id, projectId, workspaceId, query.data.fingerprint])} />;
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
  const missing = scan.items.filter(i => i.state === "missing");
  return <View style={{ gap: 10 }}>
    <View style={row}>
      <Text accessibilityRole="header" style={{ ...title, flexGrow: 1 }}>Milestones</Text>
      <PulseButton theme={theme} compact label={busy ? "Scanning…" : "Refresh"} disabled={busy} onPress={refresh} />
    </View>
    <Text selectable style={small}>{scan.revision.slice(0, 12)} · Scanned {new Date(scan.scannedAt).toLocaleTimeString()}</Text>
    {scan.items.map(item => {
      const open = item.id === expanded;
      const status = { linked: "Linked", present: "Present", review: "Review", missing: "Missing" }[item.state];
      return <View key={item.id} style={{ gap: 8, paddingBottom: open ? 10 : 0, borderBottomWidth: 1, borderColor: colors.border }}>
        <Pressable accessibilityRole="button" accessibilityLabel={item.name} accessibilityState={{ expanded: open }}
          onPress={() => { expand(open ? "" : item.id); edit(false); save.reset(); }}
          style={{ ...row, minHeight: 48 }}>
          <Text style={{ ...title, flexGrow: 1, flexShrink: 1 }}>{open ? "⌄" : "›"}  {item.name}</Text>
          <Text style={{ ...small, color: item.state === "review" ? colors.statusWarning : colors.foregroundMuted }}>{status}</Text>
        </Pressable>
        {open && <>
          <Text style={small}>{item.verdict}</Text>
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
          {item.id !== "tests" && <PulseButton theme={theme} label={editing ? "Cancel" : item.previous ? "Change source" : "Link source"}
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
    {!!missing.length && <PulseButton theme={theme} compact label={drafting ? "Cancel draft" : "Review missing deliverables"}
      onPress={() => draft(!drafting)} />}
    {drafting && <Draft {...props} />}
    {props.children}
  </View>;
}

function Draft(props: ReviewProps) {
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
  const create = useMutation({ mutationFn: () => plan({ ...scope(props), fingerprint: scan.fingerprint,
    ids, teamId: team!.id, revision: team!.revision, lead }), retry: false });
  const small = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  if (create.data) return <PulseButton theme={theme} primary label="Review plan in Teams"
    onPress={() => props.openScreen({ screenId: "mesh", params: { view: "teams", runId: create.data.runId } })} />;
  return <View style={{ gap: 8 }}>
    <Text style={small}>Select missing files · {ids.length} selected</Text>
    {scan.items.filter(item => item.state === "missing").map(item => <PulseButton theme={theme} key={item.id}
      label={item.destination} selected={ids.includes(item.id)} disabled={create.isPending}
      onPress={() => pick(ids.includes(item.id) ? ids.filter(id => id !== item.id) : [...ids, item.id])} />)}
    <Text style={small}>Team</Text>
    {options.data?.teams.map(t => <PulseButton theme={theme} key={t.id} label={t.name} selected={selected === t.id} onPress={() => choose(t.id)} />)}
    <Text style={small}>Lead in this workspace</Text>
    {options.data?.leads.map(a => <PulseButton theme={theme} key={a.id} label={a.title || a.id} selected={lead === a.id} onPress={() => assign(a.id)} />)}
    {options.isError && <Text style={small}>Unable to verify team access.</Text>}
    {options.data && (!options.data.teams.length || !options.data.leads.length) && <Text style={small}>Set up a team and open an agent in this workspace first.</Text>}
    {team && ids.map((id, i) => {
      const m = team.members[i % team.members.length]!;
      return <Text key={id} style={small}>{m.name} · {m.role ?? "Member"} → {scan.items.find(t => t.id === id)?.destination}</Text>;
    })}
    <Text style={small}>Isolated worktrees · No overwrite, merge or push. Review the plan before starting.</Text>
    <PulseButton theme={theme} primary label="Prepare draft plan" disabled={busy || !team || !lead || !ids.length || create.isPending}
      onPress={() => create.mutate()} />
    {create.isError && <Text style={small}>Plan blocked. Check the revision, project access and eligible workers.</Text>}
  </View>;
}
