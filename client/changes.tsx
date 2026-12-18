import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";
import { changesRpc } from "../shared/quality";

type Props = {
  hostId: string;
  theme: PluginSurfaceProps["theme"];
  selection: string;
  select: (key: string) => void;
  run: Run;
  candidateDigest: string;
  project: { projectId: string; base: string; head: string };
};

export function CandidateChanges({ hostId, theme: { colors, fontSize }, run, project, candidateDigest, selection, select }: Props) {
  const key = JSON.stringify([hostId, run.id, run.revision, candidateDigest, project.projectId]);
  const open = selection === key;
  const { projectId, base, head } = project;
  const read = useRpc(changesRpc);
  const { data, isError, isFetching } = useQuery({
    queryKey: ["agentmesh", hostId, changesRpc.name, run.id, run.revision, candidateDigest, projectId],
    queryFn: () => read({ runId: run.id, revision: run.revision, projectId, candidateDigest }),
    enabled: open, retry: false, gcTime: 0,
  });
  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 13 };
  const label = open ? "Hide changes" : "View changes";
  return <View style={{ gap: 6 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={label + " · " + projectId}
      accessibilityState={{ expanded: open }} onPress={() => select(open ? "" : key)}
      style={{ paddingVertical: 12, gap: 4 }}>
      <Text style={{ color: colors.accent, fontWeight: "600" }}>{label} · {projectId}</Text>
      <Text selectable style={detail}>{base.slice(0, 10)} → {head.slice(0, 10)}</Text>
    </Pressable>
    {open && <>
      <Text selectable style={detail}>Base · {base}</Text>
      <Text selectable style={detail}>Candidate · {head}</Text>
      {isFetching ? <Text style={detail}>Checking project access…</Text> :
        isError || !data || data.base !== base || data.head !== head ?
          <Text style={{ color: colors.statusWarning }}>Preview unavailable. Check project access and refresh the candidate.</Text> : <>
          <Text style={detail}>{data.files} {data.files === 1 ? "file" : "files"} · Committed changes only</Text>
          {data.omitted && <Text style={{ color: colors.statusWarning }}>Some files or sensitive lines were omitted.</Text>}
          {data.truncated && <Text style={{ color: colors.statusWarning }}>Preview truncated. Review the full revision before approval.</Text>}
          {!!data.patch && <View style={{ borderRadius: 8, padding: 10, backgroundColor: colors.surface0 }}>
            <Text selectable style={{ color: colors.foreground, fontFamily: "monospace", fontSize: fontSize?.sm ?? 13 }}>{data.patch}</Text>
          </View>}
        </>}
    </>}
  </View>;
}
