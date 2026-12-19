import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import type { Run } from "../shared/events";
import { deliveryRpc } from "../shared/delivery";
import { resultRpc } from "../shared/quality";
import { CandidateChanges } from "./changes";

type Props = PluginSurfaceProps & { run: Run };

function useResult({ host, run }: Props) {
  const inspect = useRpc(resultRpc);
  return useQuery({
    queryKey: ["agentmesh", host.id, resultRpc.name, run.id, run.revision, run.lead,
      run.tasks.map(t => [t.meshTaskId, t.state, t.stale, t.updatedAt, t.reviewDigest, t.pendingEffect])],
    queryFn: () => inspect({ runId: run.id, revision: run.revision }),
    retry: false, gcTime: 0, refetchInterval: 15_000,
  });
}

export function ProjectOutcomes(props: Props & { projectId: string; workspaceId: string }) {
  const read = useRpc(deliveryRpc);
  const { host, projectId, workspaceId } = props;
  const query = useQuery({
    queryKey: ["agentmesh", host.id, deliveryRpc.name, projectId, workspaceId],
    queryFn: () => read({ projectId, workspaceId }), retry: false, gcTime: 0, refetchInterval: 30000,
  });
  if (!query.isSuccess || query.isFetching || !query.isFetchedAfterMount) return null;
  return <VerifiedDeliverables {...props} revision={query.data.revision} />;
}

export function VerifiedDeliverables(props: Props & { revision?: string; projectId?: string }) {
  const { run, theme } = props;
  const { data, isError, isFetching } = useResult(props);
  const current = !isFetching && !isError && data?.lead === run.lead && data.runId === run.id && data.revision === run.revision;
  const verified = current && run.tasks.filter(task => {
    if ((props.projectId && task.projectId !== props.projectId) || !data.candidateDigest || task.state !== "completed" || task.stale || task.pendingEffect || !task.meshTaskId ||
        run.tasks.some(child => child.parentId === task.id)) return false;
    const checks = data.criteria.filter(c => c.taskId === task.id);
    return checks.length > 0 && checks.every(c => c.attempt === task.meshTaskId && c.projectId === task.projectId && c.head && (!props.revision || c.head === props.revision) && !c.invalidated && c.verdict === "passed");
  }).length;
  if (props.revision && !verified) return null;
  const total = props.projectId ? run.tasks.filter(task => task.projectId === props.projectId).length : run.total;
  if (props.revision && verified) return <View style={{ gap: 6, minWidth: 102 }}>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>{verified} of {total} verified</Text>
    <View style={{ height: 5, backgroundColor: theme.colors.surface2, borderRadius: 3 }}>
      <View style={{ height: 5, width: `${100 * verified / total}%`, borderRadius: 3, backgroundColor: theme.colors.statusSuccess }} />
    </View>
  </View>;
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
    {isError ? "Verification unavailable" : verified === false ? "Verification pending" : "Verified deliverables · " + verified + " of " + total}
  </Text>;
}

export function ResultReport(props: Props) {
  const { host, run, theme } = props;
  const { colors, fontSize } = theme;
  const [preview, show] = useState("");
  const { data, isError, isFetching } = useResult(props);
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };
  const label = { color: colors.foreground, fontWeight: "600" as const };
  if (isError) return <Text style={detail}>Result unavailable. Check project access and refresh the run.</Text>;
  if (!data || isFetching || data.lead !== run.lead || data.runId !== run.id || data.revision !== run.revision)
    return <Text style={detail}>Checking current evidence…</Text>;
  return <View style={{ gap: 10, padding: 12, borderRadius: 12, backgroundColor: colors.surface1 }}>
    <Text accessibilityRole="header" style={{ ...label, fontSize: fontSize?.lg ?? 18 }}>{data.verified ? "Verified result" : "Verification incomplete"}</Text>
    <Text style={label}>{data.goal}</Text>
    <Text style={detail}>Lead · {data.lead} · Plan {data.revision}</Text>
    <Text style={label}>{data.next} · {data.owner}</Text>
    {data.candidateDigest && <Text selectable style={detail}>Candidate · {data.candidateDigest}</Text>}
    {data.candidateDigest && data.criteria.map((item, index) => item.head && item.base &&
      data.criteria.findIndex(row => row.projectId === item.projectId) === index &&
      <CandidateChanges key={data.candidateDigest + item.projectId} hostId={host.id} theme={theme} selection={preview} select={show} run={run}
        candidateDigest={data.candidateDigest!} project={{ projectId: item.projectId, base: item.base, head: item.head }} />)}
    {data.criteria.map((item, index) => <View key={index} style={{ gap: 4, padding: 10, borderRadius: 8, backgroundColor: colors.surface2 }}>
      <Text style={label}>{item.title} · {item.verdict}</Text>
      {item.invalidated && <Text style={{ color: colors.statusWarning }}>Earlier evidence no longer applies. Recheck this revision.</Text>}
      <Text selectable style={detail}>{item.projectId} · {item.taskId} · {item.attempt ?? "No attempt"}</Text>
      {item.head && <Text selectable style={detail}>Revision · {item.head.slice(0, 10)}</Text>}
      {item.receipt && <Text selectable style={detail}>Inspection · {item.receipt}</Text>}
      <Text style={detail}>{item.artifacts.length ? "Authorized artifacts" : "No artifact attached"}</Text>
      {item.artifacts.map(a => <View key={a.id} style={{ gap: 2 }}>
        <Text selectable style={detail}>{a.kind} · {a.id}{a.size !== undefined ? " · " + a.size + " bytes" : ""}</Text>
        <Text selectable style={detail}>SHA-256 · {a.digest}</Text>
      </View>)}
    </View>)}
    {data.risks.map((item, i) => <Text key={i} style={{ color: colors.statusWarning }}>{item}</Text>)}
    {data.decisions.map((item, i) => <Text key={i} style={detail}>{item}</Text>)}
    {data.attempts.map(a => <Text key={a.id} selectable style={detail}>{a.taskId} · {a.id} · {a.peer} · {a.state}</Text>)}
    <Text style={detail}>Measured cost · {data.cost ? data.cost.amount + " " + data.cost.currency : "Unknown"}</Text>
    <Text style={label}>Release requires separate approval</Text>
  </View>;
}
