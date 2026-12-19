import { useState } from "react";
import { defineSettings } from "@getpaseo/plugin";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import { z } from "zod";
import { persistentMemberSchema, type PersistentMember, type PersistentTeam, teamsSaveRpc } from "../shared/teams";
import type { Run } from "../shared/events";
import { PulseButton } from "./pulse";
import { generateUuid } from "./cockpit-shared";
import { LiveSessions } from "./live-sessions";

// Copy only profile fields. Placement, consent and reporting relationships stay on the team.
const profile = persistentMemberSchema.pick({ id: true, name: true, avatar: true, role: true, stack: true,
  instructions: true, requiredTools: true, requiredSkills: true, memoryInstructions: true });
const library = defineSettings({ id: "member-library", version: 1, scope: "device",
  schema: z.strictObject({ profiles: z.array(profile).max(256).default([]) }) });
type Props = PluginSurfaceProps & {
  teams: PersistentTeam[]; runs: Run[]; pending: boolean; stale?: boolean;
  save: (input: z.input<typeof teamsSaveRpc.input>) => Promise<void>;
  machineNames?: ReadonlyMap<string, string>;
  inspect?: (run: string, task: string) => void;
};

export function Roster(props: Props) {
  const { theme, layout, teams, stale, pending } = props;
  const { colors, fontSize } = theme;
  const store = useSettings(library);
  const profiles = store.status === "ready" ? store.values.profiles ?? [] : [];
  const [mode, show] = useState("Org chart");
  const [teamId, choose] = useState("");
  const team = teamId ? teams.find(t => t.id === teamId) : teams[0];
  const [selected, select] = useState("");
  const [search, filter] = useState("");
  const [error, fail] = useState("");
  const [draft, edit] = useState<PersistentMember>();
  const member = team?.members.find(m => m.id === (selected || team.leadMemberId));
  const locked = stale || pending || store.saving;
  const label = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const row: ViewStyle = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 };
  const field = (title: string, value: string, onChangeText: (value: string) => void, multiline = false) =>
    <View style={{ gap: 4 }}><Text style={label}>{title}</Text>
      <TextInput accessibilityLabel={title} value={value} onChangeText={onChangeText} multiline={multiline}
        style={{ ...normal, minHeight: multiline ? 76 : 44, backgroundColor: colors.surface0, borderRadius: 8, padding: 10 }} />
    </View>;
  function reset(next: string) { show(next); edit(undefined); fail(""); select(""); }
  async function update(item: PersistentMember) {
    if (locked || !team) return;
    const { revision, ...copy } = team;
    const exists = team.members.some(m => m.id === item.id);
    try {
      await props.save({ ...copy, expectedRevision: revision,
        members: exists ? team.members.map(m => m.id === item.id ? item : m) : [...team.members, item] });
      reset("Org chart");
      select(item.id);
    } catch { fail("Team could not be saved. Check reporting lines and refresh the roster."); }
  }
  async function commit() {
    if (!draft || locked) return;
    const result = persistentMemberSchema.safeParse({ ...draft, name: draft.name.trim() });
    if (!result.success || !draft.role?.trim()) return fail("Enter a name, role and valid comma-separated skills and tools.");
    if (mode === "Org chart") return update(result.data);
    if (store.status !== "ready") return fail("Member library unavailable.");
    const next = profiles.filter(m => m.id !== draft.id);
    if (!await store.save({ profiles: [...next, profile.parse(result.data)] }, store.revision))
      return fail("Could not save the profile. Reload the library.");
    edit(undefined);
    fail("");
  }
  function branch(m: PersistentMember, path: string[]): React.ReactNode {
    if (!team || path.includes(m.id)) return null;
    const reports = team.members.filter(child => child.id !== team.leadMemberId && (child.reportsTo ?? team.leadMemberId) === m.id);
    return <View key={m.id} style={{ alignItems: layout.compact ? "stretch" : "center", flexShrink: 1 }}>
      {!!path.length && <View style={{ marginLeft: layout.compact ? 16 : 0, height: 16, width: 1, backgroundColor: colors.border }} />}
      <Pressable accessibilityRole="button" accessibilityLabel={"Inspect member · " + m.name}
        onPress={() => { select(m.id); edit(undefined); }} accessibilityState={{ selected: member?.id === m.id }}
        style={{ ...row, flexDirection: layout.compact ? "row" : "column", justifyContent: "center",
          backgroundColor: member?.id === m.id ? colors.surface2 : colors.surface0, borderRadius: 10, padding: 14,
          minWidth: 140, maxWidth: layout.compact ? undefined : 190,
          borderWidth: 1, borderColor: member?.id === m.id ? colors.accent : colors.border }}>
        <Icon name={m.avatar ?? "User"} size={22} color={colors.accent} />
        <View style={{ flexShrink: 1, gap: 3, alignItems: layout.compact ? "flex-start" : "center" }}>
          <Text style={{ ...normal, fontWeight: "600" }}>{m.name}</Text>
          <Text style={label}>{m.role ?? (path.length ? "Member" : "Team lead")}</Text>
          {!!m.stack && <Text style={label}>{m.stack}</Text>}
          {layout.compact && !!path.length && <Text style={label}>Reports to {team.members.find(p => p.id === path.at(-1))?.name}</Text>}
        </View>
      </Pressable>
      {!!reports.length && <>
        {!layout.compact && <View style={{ height: 16, width: 1, backgroundColor: colors.border }} />}
        <View style={{ flexDirection: layout.compact ? "column" : "row", flexWrap: "wrap", gap: 10,
          paddingLeft: layout.compact ? 12 : 0, justifyContent: "center", borderTopWidth: !layout.compact && reports.length > 1 ? 1 : 0, borderColor: colors.border }}>
          {reports.map(child => branch(child, [...path, m.id]))}
        </View>
      </>}
    </View>;
  }
  const lead = team?.members.find(m => m.id === team.leadMemberId);
  return <View style={{ gap: 12 }}>
    <View style={row}>{teams.map(t => <PulseButton key={t.id} compact theme={theme} label={t.name}
      selected={t.id === team?.id} onPress={() => { reset("Org chart"); choose(t.id); }} />)}</View>
    <View style={row}>
      {["Org chart", "Live", "Member library"].map(tab => <PulseButton key={tab} theme={theme} compact
        label={tab} selected={mode === tab} onPress={() => reset(tab)} />)}
      {team && mode === "Org chart" && <PulseButton theme={theme} compact primary icon="Plus" label="Add member" onPress={() => reset("Member library")} />}
    </View>
    {mode === "Org chart" && lead && team && <View style={{ flexDirection: layout.compact ? "column" : "row", flexWrap: "wrap", gap: 12 }}>
      <View style={{ flexGrow: 1, flexBasis: layout.compact ? undefined : 450, gap: 10 }}>
        <Text style={label}>{team.repositories.join(", ") || "No repositories assigned"}</Text>
        {branch(lead, [])}
      </View>
      {member && !draft && <View style={{ gap: 8, padding: 14, flexGrow: 1, flexBasis: layout.compact ? undefined : 220, backgroundColor: colors.surface2, borderRadius: 10 }}>
        <Text style={{ ...normal, fontWeight: "600" }}>{member.name}</Text>
        <Text style={label}>{member.role ?? member.name} · {member.stack || "Generalist"}</Text>
        <Text style={label}>Skills · {member.requiredSkills.join(", ") || "None required"}</Text>
        <Text style={label}>Tools · {member.requiredTools.join(", ") || "None required"}</Text>
        <Text style={normal}>{member.instructions}</Text>
        <PulseButton theme={theme} label="Edit team member" disabled={locked} onPress={() => edit({ ...member, role: member.role ?? member.name })} />
      </View>}
    </View>}
    {mode === "Live" && <>
      {team && <LiveSessions {...props} runs={props.runs.filter(run => run.schedule?.delivery?.teamId === team.id)} />}
      {props.runs.some(run => !run.schedule?.delivery) && <>
        <Text style={normal}>Other active runs</Text>
        <LiveSessions {...props} runs={props.runs.filter(run => !run.schedule?.delivery)} />
      </>}
    </>}
    {mode === "Member library" && !draft && <>
      {field("Search members", search, filter)}
      {profiles.filter(p => [p.name, p.role, p.stack, ...p.requiredSkills].join(" ").toLowerCase().includes(search.trim().toLowerCase())).map(p =>
        <View key={p.id} style={row}>
          <Icon name={p.avatar ?? "User"} size={18} color={colors.accent} />
          <Text style={{ ...normal, flexGrow: 1 }}>{p.name} · {p.role} · {p.stack || "Generalist"}</Text>
          <PulseButton theme={theme} label="Edit profile" compact onPress={() => edit(persistentMemberSchema.parse(p))} />
          {team && <PulseButton theme={theme} compact label={"Add to " + team.name} disabled={locked || team.members.some(m => m.id === p.id)}
            onPress={() => update(persistentMemberSchema.parse({ ...p, reportsTo: team.leadMemberId }))} />}
        </View>)}
      <PulseButton theme={theme} compact label="New profile" disabled={locked || store.status !== "ready"}
        onPress={() => edit(persistentMemberSchema.parse({ id: generateUuid(), name: "New member", avatar: "User" }))} />
    </>}
    {draft && <>
      <Text style={label}>{mode === "Org chart" ? "Changes apply only to " + team?.name : "Reusable profile · Project history stays in its repository"}</Text>
      {field("Name", draft.name, name => edit({ ...draft, name }))}
      <View style={row}>{(["User","Code","Search","Shield","Database","Workflow"] as const).map(icon =>
        <PulseButton compact key={icon} theme={theme} icon={icon} label={icon} selected={draft.avatar === icon} onPress={() => edit({ ...draft, avatar: icon })} />)}</View>
      {field("Role", draft.role ?? "", role => edit({ ...draft, role }))}
      {field("Technology focus (optional)", draft.stack ?? "", stack => edit({ ...draft, stack }))}
      {field("Skills", draft.requiredSkills.join(","), value => edit({ ...draft, requiredSkills: value ? value.split(",").map(s => s.trim()) : [] }))}
      {field("Tools", draft.requiredTools.join(","), value => edit({ ...draft, requiredTools: value ? value.split(",").map(s => s.trim()) : [] }))}
      {field("Role prompt", draft.instructions, instructions => edit({ ...draft, instructions }), true)}
      {field("Memory instructions", draft.memoryInstructions ?? "", memoryInstructions => edit({ ...draft, memoryInstructions }), true)}
      {mode === "Org chart" && team && draft.id !== team.leadMemberId && <View style={row}>
        <Text style={label}>Reports to</Text>
        {team.members.filter(m => m.id !== draft.id).map(m => <PulseButton compact theme={theme} key={m.id} label={m.name}
          selected={m.id === draft.reportsTo} onPress={() => edit({ ...draft, reportsTo: m.id })} />)}
      </View>}
      <View style={row}>
        <PulseButton theme={theme} compact primary disabled={locked} label={mode === "Org chart" ? "Save member" : "Save profile"} onPress={commit} />
        <PulseButton theme={theme} compact label="Cancel" onPress={() => edit(undefined)} />
      </View>
    </>}
    {!!error && <Text style={{ ...label, color: colors.statusDanger }}>{error}</Text>}
  </View>;
}
