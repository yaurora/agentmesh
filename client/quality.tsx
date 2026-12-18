import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";
import { inspectionCell, qualityRpc, type QualityRequest } from "../shared/quality";
import { CandidateChanges } from "./changes";

type Props = PluginSurfaceProps & { run: Run; stale?: boolean };

export function Quality(props: Props) {
  const [open, toggle] = useState(false);
  const { colors } = props.theme;
  return <View style={{ gap: 8 }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Evidence" accessibilityState={{ expanded: open }}
      onPress={() => toggle(!open)} style={{ padding: 10, borderRadius: 8, backgroundColor: colors.surface2 }}>
      <Text style={{ color: colors.foreground }}>Evidence · {open ? "Hide checks" : "Inspect checks"}</Text>
    </Pressable>
    {open && !props.stale && <Evidence {...props} key={props.host.id + ":" + props.run.id + ":" + props.run.revision} />}
  </View>;
}

function Evidence({ host, run, layout, theme }: Props) {
  const { colors, fontSize } = theme;
  const [preview, show] = useState("");
  const send = useRpc(qualityRpc);
  const client = useQueryClient();
  const [selection, select] = useState("");
  const { data, isError, isFetching } = useQuery({
    queryKey: ["agentmesh", host.id, qualityRpc.name, run.id, run.revision],
    queryFn: () => send({ action: "inspect", runId: run.id }),
    gcTime: 0, retry: false, refetchInterval: 10_000,
  });
  const inspect = useMutation({
    mutationFn: (request: QualityRequest) => send(request),
    onSettled: () => client.invalidateQueries({ predicate: q =>
      q.queryKey[0] === "agentmesh" && q.queryKey[1] === host.id && q.queryKey.includes(run.id) }),
  });
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  if (isError) return <Text style={detail}>Check the host connection and project access.</Text>;
  if (!data || isFetching) return <Text style={detail}>Checking the candidate…</Text>;
  if ("reason" in data) return <Text style={detail}>{data.reason}</Text>;
  const selected = data.criteria.find(c => c.id === selection);
  return <>
    <Text style={normal}>{data.ready ? "Manual inspections passed" : "Delivery blocked"}</Text>
    <Text selectable style={detail}>Candidate · {data.candidateDigest}</Text>
    {data.repositories.map(project => <CandidateChanges key={data.candidateDigest + project.projectId}
      hostId={host.id} theme={theme} selection={preview} select={show} run={run} project={project} candidateDigest={data.candidateDigest} />)}
    <View style={{ gap: 10, flexDirection: layout.compact ? "column" : "row" }}>
      <View style={{ gap: 4, flex: layout.compact ? undefined : 1 }}>
        {data.criteria.map(item => {
          const label = item.title + " · " + item.status;
          return <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={label}
            accessibilityState={{ selected: item.id === selection }} onPress={() => select(item.id)}
            style={{ padding: 10, borderRadius: 8, backgroundColor: colors.surface2 }}>
            <Text style={{ ...normal, color: selection === item.id ? colors.accent : colors.foreground }}>{label}</Text>
          </Pressable>;
        })}
      </View>
      {selected && <View style={{ gap: 6, flex: layout.compact ? undefined : 1 }}>
        {selected.invalidated && <Text style={{ color: colors.statusWarning }}>Earlier evidence no longer applies. Recheck this revision.</Text>}
        {selected.cells.map(cell => <View key={cell.id} style={{ gap: 6 }}>
          <Text style={normal}>{cell.checkId} · {cell.id} · {cell.status}</Text>
          <Text selectable style={detail}>Operator host · {cell.peerId}</Text>
          {cell.result && <Text selectable style={detail}>Receipt · {cell.result.executionId}</Text>}
          {cell.result?.finishedAt && <Text style={detail}>{new Date(cell.result.finishedAt).toISOString()}</Text>}
          {cell.result?.artifacts?.map(a => <Text selectable style={detail} key={a.id}>
            {a.kind} · {a.id} · {a.size} bytes · {a.digest}
          </Text>)}
          {cell.status === "untested" && cell.id === inspectionCell && <>
            <Text style={detail}>Confirm only after inspecting this exact revision. This records manual evidence only.</Text>
            {(["passed", "failed"] as const).map(action =>
              <Pressable key={action} accessibilityRole="button" accessibilityLabel={"Mark inspection " + action}
                disabled={isFetching || inspect.isPending}
                onPress={() => inspect.mutate({ action, runId: run.id, candidateDigest: data.candidateDigest,
                  revision: data.revision, criterionId: selected.id })}
                style={{ backgroundColor: colors.surface2, padding: 10, borderRadius: 8 }}>
                <Text style={{ color: action === "passed" ? colors.accent : colors.statusDanger }}>Mark inspection {action}</Text>
              </Pressable>)}
          </>}
        </View>)}
      </View>}
    </View>
    {inspect.isError && <Text style={{ color: colors.statusWarning }}>Review the latest candidate and your access before retrying.</Text>}
  </>;
}
