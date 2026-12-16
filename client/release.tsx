import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";
import { releasePreview } from "../shared/release";

export function Release({ host, theme, run, layout, stale }: PluginSurfaceProps & { run: Run; stale?: boolean }) {
  const [open, toggle] = useState(false);
  const read = useRpc(releasePreview);
  const { data, isError } = useQuery({
    queryKey: ["agentmesh", host.id, releasePreview.name, run.id, run.revision],
    queryFn: () => read({ runId: run.id, revision: run.revision }),
    enabled: open && !stale, gcTime: 0, retry: false, refetchInterval: 10_000,
  });
  const { colors, fontSize } = theme;
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  return <View style={{ gap: 8 }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Delivery" accessibilityState={{ expanded: open }}
      onPress={() => toggle(!open)} style={{ padding: 10, backgroundColor: colors.surface2, borderRadius: 8 }}>
      <Text style={{ ...normal, color: colors.foreground }}>Delivery · {open ? "Hide drafts" : "Preview drafts"}</Text>
    </Pressable>
    {open && (stale || isError ? <Text style={detail}>Check the host connection and project access.</Text>
      : !data ? <Text style={detail}>Checking integration evidence…</Text>
      : <>
        <Text style={normal}>{data.status === "verified" ? "Integration checks passed" :
          data.status === "blocked" ? "Blocked by integration checks" : "Waiting for an integration candidate"}</Text>
        <Text style={detail}>Local preview only. Publication, merge and deployment require an authorized broker.</Text>
        {data.drafts.map(draft => <View key={draft.projectId}
          style={{ gap: 6, padding: layout.compact ? 8 : 12, borderRadius: 8, backgroundColor: colors.surface2 }}>
          <Text selectable style={{ ...normal, fontWeight: "600" }}>{draft.projectId} · {draft.title}</Text>
          <Text selectable style={detail}>{draft.branch}</Text>
          <Text selectable style={normal}>{draft.body}</Text>
        </View>)}
      </>)}
  </View>;
}
