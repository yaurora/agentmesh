import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";
import { resultRpc } from "../shared/quality";

type Props = PluginSurfaceProps & { run: Run };

export function RunResult(props: Props) {
  const [open, toggle] = useState(false);
  const { run, theme: { colors } } = props;
  return <View style={{ gap: 8 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={"Result · " + run.title}
      accessibilityState={{ expanded: open }} onPress={() => toggle(!open)}
      style={{ paddingHorizontal: 12, paddingVertical: 12, borderRadius: 10, backgroundColor: colors.surface2 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{open ? "Hide result" : "Result · Review checks and handoffs"}</Text>
    </Pressable>
    {open && <Report {...props} />}
  </View>;
}

function Report({ host, run, theme: { colors } }: Props) {
  const inspect = useRpc(resultRpc);
  const { data, isError, isFetching } = useQuery({
    queryKey: ["agentmesh", host.id, resultRpc.name, run.id, run.revision, run.lead,
      run.tasks.map(t => [t.meshTaskId, t.state, t.stale, t.updatedAt, t.reviewDigest, t.pendingEffect])],
    queryFn: () => inspect({ runId: run.id, revision: run.revision }),
    retry: false, gcTime: 0, refetchInterval: 15_000,
  });
  const detail = { color: colors.foregroundMuted, fontSize: 13 };
  const label = { color: colors.foreground, fontWeight: "600" as const };
  if (isError) return <Text style={detail}>Result unavailable. Check project access and refresh the run.</Text>;
  if (!data || isFetching || data.lead !== run.lead || data.runId !== run.id || data.revision !== run.revision)
    return <Text style={detail}>Checking current evidence…</Text>;
  return <View style={{ gap: 10, padding: 12, borderRadius: 12, backgroundColor: colors.surface1 }}>
    <Text accessibilityRole="header" style={{ ...label, fontSize: 18 }}>{data.verified ? "Verified result" : "Verification incomplete"}</Text>
    <Text style={label}>{data.goal}</Text>
    <Text style={detail}>Lead · {data.lead} · Plan {data.revision}</Text>
    <Text style={label}>{data.next} · {data.owner}</Text>
    {data.candidateDigest && <Text selectable style={detail}>Candidate · {data.candidateDigest}</Text>}
    {data.criteria.map((item, index) => <View key={index} style={{ gap: 4, padding: 10, borderRadius: 8, backgroundColor: colors.surface2 }}>
      <Text style={label}>{item.title} · {item.verdict}</Text>
      <Text selectable style={detail}>{item.projectId} · {item.taskId} · {item.attempt ?? "No attempt"}</Text>
      {item.head && <Text selectable style={detail}>{item.base} → {item.head}</Text>}
      {item.receipt && <Text selectable style={detail}>Inspection · {item.receipt}</Text>}
      {item.artifacts.map(a => <Text key={a.id} selectable style={detail}>{a.kind} · {a.id} · {a.digest}</Text>)}
    </View>)}
    {data.risks.map((item, i) => <Text key={i} style={{ color: colors.statusWarning }}>{item}</Text>)}
    {data.decisions.map((item, i) => <Text key={i} style={detail}>{item}</Text>)}
    {data.attempts.map(a => <Text key={a.id} selectable style={detail}>{a.taskId} · {a.id} · {a.peer} · {a.state}</Text>)}
    <Text style={detail}>Measured cost · {data.cost ? data.cost.amount + " " + data.cost.currency : "Unknown"}</Text>
    <Text style={label}>Release requires separate approval</Text>
  </View>;
}
