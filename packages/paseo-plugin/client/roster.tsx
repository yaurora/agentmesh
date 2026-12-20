import { useState } from "react";
import { defineSettings } from "@getpaseo/plugin";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import { z } from "zod";
import { executorLabels, persistentMemberSchema, type PersistentMember, type PersistentTeam, teamsSaveRpc } from "../shared/teams";
import { terminalTaskStates, type Run } from "../shared/events";
import { PulseButton } from "./pulse";
import { generateUuid } from "./cockpit-shared";
import { LiveSessions, WorkerChat } from "./live-sessions";

// Copy only profile fields. Placement, consent and reporting relationships stay on the team.
const profile = persistentMemberSchema.pick({ id: true, name: true, avatar: true, role: true, stack: true,
  providerChoices: true, instructions: true, requiredTools: true, requiredSkills: true, memoryInstructions: true });
export const library = defineSettings({ id: "member-library", version: 1, scope: "device",
  schema: z.strictObject({ profiles: z.array(profile).max(256).default([]) }) });
type Props = PluginSurfaceProps & {
  teams: PersistentTeam[]; runs: Run[]; pending: boolean; stale?: boolean;
  save: (input: z.input<typeof teamsSaveRpc.input>) => Promise<void>;
  machineNames?: ReadonlyMap<string, string>; machineIds?: string[];
  teamActions: React.ReactNode;
  createRun?: React.ReactNode;
  returnToLive?: { teamId?: string; session?: string };
  inspect: (run: string, task?: string, team?: string, session?: string) => void;
};

export function Roster(props: Props) {
  const { theme, layout, teams, stale, pending } = props;
  const { colors, fontSize } = theme;
  const store = useSettings(library);
  const profiles = store.status === "ready" ? store.values.profiles ?? [] : [];
  const [mode, show] = useState(props.returnToLive ? "Live" : "Org chart");
  const [menu, toggleMenu] = useState(false);
  const [teamId, choose] = useState(props.returnToLive?.teamId ?? "");
  const team = teamId ? teams.find(t => t.id === teamId) : teams[0];
  const [selected, select] = useState("");
  const [search, filter] = useState("");
  const [error, fail] = useState("");
  const [draft, edit] = useState<PersistentMember>();
  const [origin, remember] = useState<{ id: string; revision: string }>();
  const member = team?.members.find(m => m.id === (selected || team.leadMemberId));
  const locked = stale || pending || store.saving;
  const label = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const normal = { color: colors.foreground, fontSize: fontSize?.base ?? 14 };
  const row: ViewStyle = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 };
  const field = (title: string, value: string, onChangeText: (value: string) => void, multiline = false) =>
    <View style={{ gap: 4, flexGrow: 1, flexBasis: multiline || layout.compact ? undefined : 225 }}><Text style={label}>{title}</Text>
      <TextInput accessibilityLabel={title} value={value} onChangeText={onChangeText} multiline={multiline}
        style={{ ...normal, minHeight: multiline ? 68 : 44, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, borderRadius: 8, padding: 10 }} />
    </View>;
  const [libraryRevision, capture] = useState<string>();
  function openProfile(value: PersistentMember) {
    if (store.status !== "ready") return;
    capture(store.revision);
    fail("");
    edit(value);
  }
  function reset(next: string) {
    toggleMenu(false); show(next); fail(""); select("");
    if (next === "Member library" && !layout.compact && profiles[0]) openProfile(persistentMemberSchema.parse(profiles[0]));
    else edit(undefined);
  }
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
    if (mode === "Org chart") {
      if (!team || origin?.id !== team.id || origin.revision !== team.revision)
        return fail("The team changed. Cancel and review the current member before editing again.");
      return update(result.data);
    }
    if (store.status !== "ready") return fail("Member library unavailable.");
    if (store.revision !== libraryRevision) return fail("The library changed. Reopen the profile to review the latest version.");
    const next = profiles.filter(m => m.id !== draft.id);
    const { id, name, avatar, role, stack, instructions, requiredTools, requiredSkills, providerChoices, memoryInstructions } = result.data;
    const reusable = profile.parse({ id, name, avatar, role, stack, instructions, requiredTools, requiredSkills, providerChoices, memoryInstructions });
    if (!await store.save({ profiles: [...next, reusable] }, store.revision))
      return fail("Could not save the profile. Reload the library.");
    edit(undefined);
    fail("");
  }
  const visibleRuns = teamId && !team ? [] : props.runs.filter(run => run.team?.id === team?.id &&
    run.tasks.some(task => !terminalTaskStates.has(task.state) || task.pendingEffect || task.stale));
  const lead = team?.members.find(m => m.id === team.leadMemberId);
  function branch(m: PersistentMember, path: string[]): React.ReactNode {
    if (!team || path.includes(m.id)) return null;
    const reports = team.members.filter(child => child.id !== team.leadMemberId && (child.reportsTo ?? team.leadMemberId) === m.id);
    return <View key={m.id} style={{ alignItems: layout.compact ? "stretch" : "center", flexShrink: 1 }}>
      {!!path.length && <View style={{ marginLeft: layout.compact ? 16 : 0, height: layout.compact ? 6 : 24, width: 1, backgroundColor: colors.border }} />}
      <Pressable accessibilityRole="button" accessibilityLabel={"Inspect member · " + m.name}
        onPress={() => { select(layout.compact && selected === m.id ? "" : m.id); edit(undefined); }}
        accessibilityState={layout.compact ? { expanded: selected === m.id } : { selected: member?.id === m.id }}
        style={{ ...row, flexDirection: layout.compact ? "row" : "column", justifyContent: layout.compact ? "flex-start" : "center",
          backgroundColor: member?.id === m.id ? colors.surface2 : colors.surface0, borderRadius: 10, padding: layout.compact ? 9 : 16,
          minWidth: 140, maxWidth: layout.compact ? undefined : 190,
          borderWidth: 1, borderColor: member?.id === m.id ? colors.accent : colors.border }}>
        <Icon name={m.avatar ?? "User"} size={22} color={colors.accent} />
        <View style={{ flexShrink: 1, gap: 3, alignItems: layout.compact ? "flex-start" : "center" }}>
          <Text style={{ ...normal, fontWeight: "600" }}>{m.name}</Text>
          <Text style={label}>{m.role ?? (path.length ? "Member" : "Team lead")}</Text>
          {!layout.compact && !!m.stack && <Text style={label}>{m.stack}</Text>}
        </View>
        {layout.compact && <Text style={{ ...label, marginLeft: "auto" }}>{selected === m.id ? "⌄" : "›"}</Text>}
      </Pressable>
      {layout.compact && selected === m.id && inspector}
      {!!reports.length && <>
        {!layout.compact && <View style={{ height: 16, width: 1, backgroundColor: colors.border }} />}
        <View style={{ flexDirection: layout.compact ? "column" : "row", flexWrap: layout.compact ? "nowrap" : "wrap", gap: layout.compact ? 2 : 20,
          paddingLeft: layout.compact ? 12 : 0, justifyContent: "center", borderTopWidth: !layout.compact && reports.length > 1 ? 1 : 0, borderColor: colors.border }}>
          {reports.map(child => branch(child, [...path, m.id]))}
        </View>
      </>}
    </View>;
  }
  const inspector = member && team && lead && <View style={{ gap: layout.compact ? 7 : 14, padding: layout.compact ? 10 : 18, flexGrow: 1, flexBasis: layout.compact ? undefined : 245, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 14 }}>

        {layout.compact ? <Text style={label}>{member.stack || "Generalist"}</Text> : <>
        <View style={{ ...row, borderBottomWidth: 1, borderColor: colors.border, paddingBottom: 14 }}>
          <Icon name={member.avatar ?? "User"} size={24} color={colors.accent} />
          <View style={{ flexShrink: 1, gap: 4 }}>
            <Text style={{ ...normal, fontWeight: "600" }}>{member.name}</Text>
            <Text style={label}>{member.role ?? (member.id === lead.id ? "Team lead" : "Member")}</Text>
          </View>
        </View>
        {member.id !== lead.id && <Text style={label}>Reports to · {team.members.find(m => m.id === member.reportsTo)?.name ?? lead.name}</Text>}
        <Text style={label}>Preferred executor · {member.providerChoices.map(p => p.provider).join(", ") || "Automatic"}</Text>
        <Text style={label}>Machine · {member.placement.kind === "auto" ? "Automatic" : member.placement.machines.map(id => props.machineNames?.get(id) ?? id).join(", ")}</Text>
        <Text style={label}>Technology · {member.stack || "Generalist"}</Text>
        <Text style={label}>Skills · {member.requiredSkills.join(", ") || "None required"}</Text>
        <Text style={label}>Tools · {member.requiredTools.join(", ") || "None required"}</Text>
        {!!member.instructions && <Text style={normal} numberOfLines={4}>{member.instructions}</Text>}
        </>}
        {visibleRuns.flatMap(run => run.tasks.map(task => {
          const worker = run.members.find(m => m.id === task.memberId);
          if (!worker || worker.rosterId !== member.id || terminalTaskStates.has(task.state)) return null;
          const peer = task.currentPeer ?? worker.peerId;
          return <View key={run.id + "/" + task.id} style={{ gap: 6 }}>
            <Text style={normal}>{task.title}</Text>
            <Text style={label}>{props.machineNames?.get(peer) ?? peer} · {stale || task.stale ? "Last confirmed" : task.state}</Text>
            {!stale && <WorkerChat {...props} run={run} task={task} peer={peer} preview />}
          </View>;
        }))}
        <PulseButton theme={theme} label="Edit team member" disabled={locked} onPress={() => {
          remember({ id: team.id, revision: team.revision });
          edit({ ...member, role: member.role ?? member.name });
        }} />
      </View>;
  const saved = profiles.find(p => p.id === draft?.id);
  const unchanged = saved && JSON.stringify(persistentMemberSchema.parse(saved)) === JSON.stringify(draft);
  const automatic = member?.placement.kind === "auto" ? member.placement : { kind: "auto" } as const;
  const pinned = draft?.placement.kind === "pinned" ? draft.placement.machines : [];
  return <View style={{ gap: 12 }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      {team ? <Pressable accessibilityRole="button" accessibilityLabel="Switch team" accessibilityState={{ expanded: menu }}
        onPress={() => toggleMenu(!menu)} style={{ ...row, minHeight: 44, flexShrink: 1 }}>
        <Text style={{ ...normal, fontWeight: "600", fontSize: fontSize?.xl ?? 20, flexShrink: 1 }}>{team.name}</Text>
        <Icon name={menu ? "ChevronUp" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
      </Pressable> : <Text style={normal}>{teams.length ? "Team unavailable" : "Build your first team"}</Text>}
      <View style={{ ...row, gap: 4 }}>
        {["Org chart", "Live", "Member library"].map(tab => <PulseButton key={tab} theme={theme} compact
          label={tab} selected={mode === tab} onPress={() => { if (mode !== tab) reset(tab); }} />)}
      </View>
      {mode === "Member library" && <PulseButton theme={theme} primary icon="Plus" compact label="New profile"
        disabled={locked || store.status !== "ready"}
        onPress={() => openProfile(persistentMemberSchema.parse({ id: generateUuid(), name: "New member", avatar: "User" }))} />}
      {team && mode === "Org chart" && <PulseButton theme={theme} compact primary icon="Plus" label="Add member" onPress={() => reset("Member library")} />}

    </View>
    {(menu || !team) && <View style={{ ...row, padding: 12, borderRadius: 10, backgroundColor: colors.surface1 }}>
      {teams.map(t => <PulseButton key={t.id} compact theme={theme} label={t.name}
        selected={t.id === team?.id} onPress={() => { reset("Org chart"); choose(t.id); }} />)}
      {props.teamActions}
      {team && props.createRun}
    </View>}
    {mode === "Org chart" && lead && team && !draft && <View style={{ flexDirection: layout.compact ? "column" : "row", flexWrap: layout.compact ? "nowrap" : "wrap", gap: 12 }}>
      <View style={{ flexGrow: 2, flexBasis: layout.compact ? undefined : 480, padding: 18, gap: layout.compact ? 14 : 48, backgroundColor: colors.surface1, borderRadius: 14, borderWidth: 1, borderColor: colors.border, minHeight: layout.compact ? undefined : 480 }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={label}>{team.members.length} members</Text>
          <Text style={label}>{team.repositories.join(", ") || "No repositories assigned"}</Text>
        </View>
        {branch(lead, [])}
      </View>
      {!layout.compact && inspector}
    </View>}
    {mode === "Live" && <LiveSessions key={team?.id} {...props} team={team} initialSession={props.returnToLive?.session}
      inspect={(id, task, session) => props.inspect(id, task, team?.id, session)}
      runs={visibleRuns} />}
    <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 14 }}>
    {mode === "Member library" && (!layout.compact || !draft) && <View style={{ gap: 6,
      width: layout.compact ? undefined : "30%", padding: 14, borderRadius: 12, backgroundColor: colors.surface1 }}>
      <View style={row}>{field("Search members", search, filter)}</View>
      {profiles.filter(p => [p.name, p.role, p.stack, ...p.requiredSkills].join(" ").toLowerCase().includes(search.trim().toLowerCase())).map(p =>
        <Pressable key={p.id} accessibilityRole="button" accessibilityLabel={"Edit profile · " + p.name}
          accessibilityState={{ selected: p.id === draft?.id }} onPress={() => openProfile(persistentMemberSchema.parse(p))}
          style={{ ...row, padding: 12, borderRadius: 8, backgroundColor: p.id === draft?.id ? colors.surface2 : colors.surface1 }}>
          <Icon name={p.avatar ?? "User"} size={18} color={colors.accent} />
          <View style={{ gap: 3, flexShrink: 1 }}>
            <Text style={{ ...normal, fontWeight: "600" }}>{p.name}</Text>
            <Text style={label}>{p.role}</Text>
          </View>
        </Pressable>)}
      <Text style={label}>{profiles.length} reusable profiles</Text>
    </View>}
    {draft && <View style={{ flexGrow: 1, flexBasis: layout.compact ? undefined : 0, padding: 16, borderRadius: 12, gap: 12, backgroundColor: colors.surface1 }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Text style={{ ...normal, fontWeight: "600" }}>{draft.name}</Text>
        {team && mode === "Member library" && saved &&
          <PulseButton theme={theme} compact label={"Add to " + team.name} disabled={locked || !unchanged || team.members.some(m => m.id === draft.id)}
            onPress={() => update(persistentMemberSchema.parse({ ...saved, reportsTo: team.leadMemberId }))} />}
      </View>
      <Text style={label}>{mode === "Org chart" ? "Changes apply only to " + team?.name : "Reusable profile · Project history stays in its repository"}</Text>
      <View style={row}>
        {field("Name", draft.name, name => edit({ ...draft, name }))}
        {field("Role", draft.role ?? "", role => edit({ ...draft, role }))}
      </View>
      <View style={row}>{(["User","Code","Search","Shield","Database","Workflow"] as const).map(icon =>
        <PulseButton compact key={icon} theme={theme} icon={icon} label={icon} selected={draft.avatar === icon} onPress={() => edit({ ...draft, avatar: icon })} />)}</View>
      <View style={row}>{field("Technology focus (optional)", draft.stack ?? "", stack => edit({ ...draft, stack }))}</View>
      <View style={row}>
      {field("Skills", draft.requiredSkills.join(","), value => edit({ ...draft, requiredSkills: value ? value.split(",").map(s => s.trim()) : [] }))}
      {field("Tools", draft.requiredTools.join(","), value => edit({ ...draft, requiredTools: value ? value.split(",").map(s => s.trim()) : [] }))}
      </View>
      <SettingsSelect label="Preferred executor" value={draft.providerChoices[0]?.provider ?? ""}
        options={[{ label: "Automatic", value: "" },
          ...[...new Set([...Object.keys(executorLabels), ...draft.providerChoices.map(p => p.provider)])]
            .map(value => ({ label: executorLabels[value] ?? value, value }))]}
        onValueChange={provider => {
          const selected = draft.providerChoices.find(choice => choice.provider === provider);
          const rest = draft.providerChoices.filter(choice => choice !== selected);
          edit({ ...draft, providerChoices: provider ? [selected ?? { provider }, ...rest] : [] });
        }} />
      {draft.providerChoices.length > 1 && <Text style={label}>Other choices in order · {draft.providerChoices.slice(1).map(p => p.provider).join(", ")}</Text>}
      <Text style={label}>Only executors that can run unattended are eligible.</Text>
      {field("Role prompt", draft.instructions, instructions => edit({ ...draft, instructions }), true)}
      {field("Memory instructions", draft.memoryInstructions ?? "", memoryInstructions => edit({ ...draft, memoryInstructions }), true)}
      {mode === "Org chart" && <View style={row}>
        <Text style={label}>Machine</Text>
        <PulseButton compact theme={theme} label="Automatic" selected={draft.placement.kind === "auto"}
          onPress={() => edit({ ...draft, placement: automatic })} />
        {[...new Set([...props.machineIds ?? [], ...pinned])].map(id => <PulseButton key={id} theme={theme}
          compact label={props.machineNames?.get(id) ?? id} selected={pinned.includes(id)} onPress={() => {
            const machines = pinned.includes(id) ? pinned.filter(item => item !== id) : [...pinned, id];
            edit({ ...draft, placement: machines.length ? { kind: "pinned", machines } : automatic });
          }} />)}
      </View>}
      {mode === "Org chart" && team && draft.id !== team.leadMemberId && <View style={row}>
        <Text style={label}>Reports to</Text>
        {team.members.filter(m => m.id !== draft.id).map(m => <PulseButton compact theme={theme} key={m.id} label={m.name}
          selected={m.id === draft.reportsTo} onPress={() => edit({ ...draft, reportsTo: m.id })} />)}
      </View>}
      <View style={row}>
        <PulseButton theme={theme} compact primary disabled={locked} label={mode === "Org chart" ? "Save member" : "Save profile"} onPress={commit} />
        <PulseButton theme={theme} compact label="Cancel" onPress={() => { edit(undefined); fail(""); }} />
      </View>
    </View>}
    </View>
    {!!error && <Text style={{ ...label, color: colors.statusDanger }}>{error}</Text>}
  </View>;
}
