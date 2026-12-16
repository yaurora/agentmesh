import { useMutation } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { Run } from "../shared/events";
import { leadRpc, type LeadAction } from "../shared/lead";

export function LeadChange({ run, theme: { colors } }: PluginSurfaceProps & { run: Run }) {
  const request = useRpc(leadRpc);
  const action = useMutation({ mutationFn: (input: LeadAction) => request(input), retry: false });
  const scope = { runId: run.id, revision: run.revision, previous: run.lead };
  const result = action.data;
  const detail = { color: colors.foregroundMuted, fontSize: 13 };
  const normal = { color: colors.foreground, fontSize: 14 };
  function button(label: string, input?: LeadAction) {
    return <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} disabled={action.isPending}
      onPress={() => input ? action.mutate(input) : action.reset()}
      style={{ paddingVertical: 10, paddingHorizontal: 12, backgroundColor: colors.surface2, borderRadius: 8 }}>
      <Text style={{ color: action.isPending ? colors.foregroundMuted : colors.accent }}>{label}</Text>
    </Pressable>;
  }
  return <View style={{ gap: 6, alignItems: "flex-start" }}>
    {run.leadHistory?.map(h => <Text key={h.previous} style={detail}>
      Lead changed · {h.previous} → {h.next} · {new Date(h.changedAt).toLocaleString()}
    </Text>)}
    {!result && button("Replace failed lead", { ...scope, action: "candidates" })}
    {action.isPending && <Text style={detail}>Checking sessions and role access…</Text>}
    {result?.status === "candidates" && <>
      <Text style={detail}>{result.candidates.length ? "Choose an idle agent in this workspace" : "No eligible idle agent in this workspace."}</Text>
      {result.candidates.map(c => button("Review " + c.title + " · " + c.id, { ...scope, action: "review", next: c.id }))}
    </>}
    {result?.status === "reviewed" && <View style={{ width: "100%", padding: 14, gap: 8, backgroundColor: colors.surface1, borderRadius: 12 }}>
      <Text accessibilityRole="header" style={{ ...normal, fontWeight: "600" }}>{result.brief.previous} → {result.brief.next} · Plan {result.brief.revision}</Text>
      <Text style={normal}>{result.brief.goal}</Text>
      <Text style={detail}>No approvals or coordinator rights transfer. Workers keep their existing assignments.</Text>
      {run.approval === "approved" && <Text style={detail}>New dispatches will pause until you review the plan again.</Text>}
      {result.brief.assignments.map(a => <View key={a.id} style={{ gap: 4, borderTopWidth: 1, borderColor: colors.border, paddingTop: 8 }}>
        <Text style={normal}>{a.title} · {a.role} on {a.peer}</Text>
        <Text style={detail}>{a.state}{a.acceptedHead ? " · Accepted " + a.acceptedHead : ""}</Text>
        {!!a.waiting.length && <Text style={detail}>Waiting for {a.waiting.join(", ")}</Text>}
        {a.questions.map((q, i) => <Text key={i} style={detail}>Question · {q}</Text>)}
        {a.decision && <Text style={{ color: colors.statusWarning }}>{a.decision}</Text>}
        <Text style={normal}>Next · {a.nextAction}</Text>
      </View>)}
      {button("Confirm lead change", { ...scope, action: "confirm", confirmation: result.confirmation })}
    </View>}
    {result?.status === "changed" && <Text style={normal}>Lead assigned · {result.lead}{result.delivered ? "" : " · Verify brief delivery before continuing"}</Text>}
    {result?.status === "blocked" && <Text style={{ color: colors.statusWarning }}>{result.reason}</Text>}
    {action.isError && <Text style={{ color: colors.statusWarning }}>Refresh the run and verify the active lead before retrying.</Text>}
    {result && button("Close lead review")}
  </View>;
}
