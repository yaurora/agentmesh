import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";
import { routingRpc } from "../shared/routing";

type Props = PluginSurfaceProps & { run: Run; task: Run["tasks"][number] };

export function Routing(props: Props) {
  const [open, toggle] = useState(false);
  const { task, theme: { colors } } = props;
  if (!task.meshTaskId || task.stale) return null;
  if (task.protocol !== "mcp" || !task.agentId)
    return <Text style={{ color: colors.foregroundMuted }}>Worker model, route and cost · Unknown</Text>;
  return <View style={{ gap: 6 }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Model and usage" accessibilityState={{ expanded: open }}
      onPress={() => toggle(!open)} style={{ paddingVertical: 12, paddingHorizontal: 10, borderRadius: 10, backgroundColor: colors.surface2 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{open ? "Hide model and usage" : "Model and usage"}</Text>
    </Pressable>
    {open && <WorkerUsage {...props} meshTaskId={task.meshTaskId} />}
  </View>;
}

function WorkerUsage({ host, run, task, meshTaskId, theme: { colors, fontSize } }: Props & { meshTaskId: string }) {
  const inspect = useRpc(routingRpc);
  const request = { runId: run.id, revision: run.revision, taskId: task.id, meshTaskId };
  const { data, isFetching, isError } = useQuery({
    queryKey: ["agentmesh", host.id, routingRpc.name, request, task.currentPeer, task.agentId, task.updatedAt, task.state],
    queryFn: () => inspect(request), gcTime: 0, retry: false, refetchInterval: 15_000,
  });
  const detail = { fontSize: fontSize?.sm ?? 13, color: colors.foregroundMuted };
  const label = { fontSize: fontSize?.base ?? 14, color: colors.foreground };
  if (isError || (data && data.meshTaskId !== meshTaskId))
    return <Text style={detail}>Usage unavailable. Check the worker connection and project access.</Text>;
  if (isFetching || !data) return <Text style={detail}>Checking the current worker…</Text>;
  const { requested, observed } = data;
  const { usage } = observed;
  return <View style={{ gap: 6, paddingHorizontal: 10 }}>
    <Text selectable style={detail}>Requested provider · {requested?.provider ?? "Unknown"}</Text>
    <Text selectable style={detail}>Requested model · {requested?.model ?? "Unknown"}</Text>
    <Text style={detail}>Requested route · {requested ? requested.gateway ? "Mesh gateway" : "Provider default" : "Unknown"}</Text>
    <Text selectable style={label}>Observed provider · {observed.provider}</Text>
    <Text selectable style={label}>Observed model · {observed.model ?? "Unknown"}</Text>
    <Text style={label}>Observed route · Unknown</Text>
    <Text style={{ ...label, fontWeight: "600", marginTop: 6 }}>Latest worker session report</Text>
    <Text style={detail}>Input · {usage?.inputTokens ?? "Unknown"}   Output · {usage?.outputTokens ?? "Unknown"}</Text>
    <Text style={detail}>Cached input · {usage?.cachedInputTokens ?? "Unknown"}</Text>
    <Text style={label}>Reported cost · {usage?.totalCostUsd === undefined ? "Unknown" : usage.totalCostUsd + " USD"}</Text>
    <Text style={detail}>Token counts and cost cover the provider’s latest report. Run total remains unknown.</Text>
  </View>;
}
