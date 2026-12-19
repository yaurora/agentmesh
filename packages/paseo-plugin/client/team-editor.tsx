import { Roster, library } from "./roster";
import { useState } from "react";
import { Text, View } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  persistentMemberSchema, teamsImportRpc, teamsListRpc, teamsResolveConflictRpc, teamsSaveRpc,
  type PersistentTeam,
} from "../shared/teams";
import { AccentCard, MicroLabel, PulseButton, StatusPill } from "./pulse";

const blueprints: Array<{
  name: string;
  slug: string;
  summary: string;
  members: PersistentTeam["members"];
}> = [
  {
    name: "Full-Stack Triad",
    slug: "full-stack-triad",
    summary: "Lead + Backend + QA",
    members: [
      { id: "lead", name: "Lead Architect", instructions: "Coordinate goal, review bundles and verify criteria.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], placement: { kind: "auto" }, maxConcurrent: 2 },
      { id: "backend", name: "Backend Engineer", instructions: "Implement API and unit tests.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], reportsTo: "lead", placement: { kind: "auto" }, maxConcurrent: 3 },
      { id: "qa", name: "QA Verifier", instructions: "Run regression checks on candidate commits.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], reportsTo: "lead", placement: { kind: "auto" }, maxConcurrent: 2 },
    ],
  },
  {
    name: "Cross-Platform",
    slug: "cross-platform",
    summary: "macOS Client + Linux API",
    members: [
      { id: "lead", name: "Lead Architect", instructions: "Align client and server contracts.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], placement: { kind: "auto" }, maxConcurrent: 2 },
      { id: "ios", name: "macOS Client", instructions: "Build and test client changes on macOS.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], reportsTo: "lead", placement: { kind: "auto", os: "darwin" }, maxConcurrent: 2 },
      { id: "api", name: "Linux API", instructions: "Build and test services on Linux.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], reportsTo: "lead", placement: { kind: "auto", os: "linux" }, maxConcurrent: 2 },
    ],
  },
  {
    name: "Review Squad",
    slug: "review-squad",
    summary: "Implementer + Independent Auditor",
    members: [
      { id: "lead", name: "Lead Auditor", instructions: "Review diffs, security boundaries and acceptance checks.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], placement: { kind: "auto" }, maxConcurrent: 2 },
      { id: "dev", name: "Implementer", instructions: "Deliver scoped commits with tests.", providerChoices: [], launchModePolicy: {}, requiredTools: ["git"], requiredSkills: [], reportsTo: "lead", placement: { kind: "auto" }, maxConcurrent: 2 },
    ],
  },
];

export function PersistentTeamsBar(props: PluginSurfaceProps & { stale?: boolean; runs: import("../shared/events").Run[];
  machineNames?: ReadonlyMap<string, string>; machineIds?: string[]; returnToLive?: { teamId?: string; session?: string }; createRun?: React.ReactNode; inspect: (id: string, task?: string, team?: string, session?: string) => void }) {
  const { host, theme, layout, stale } = props;
  const { colors, fontSize } = theme;
  const listTeams = useRpc(teamsListRpc);
  const saveTeam = useRpc(teamsSaveRpc);
  const importTeam = useRpc(teamsImportRpc);
  const resolveConflict = useRpc(teamsResolveConflictRpc);
  const qc = useQueryClient();
  const [createRequested, setCreating] = useState<boolean>();
  const [importing, setImporting] = useState(false);
  const [name, setName] = useState(blueprints[0]!.name);
  const [repo, setRepo] = useState("");
  const profiles = useSettings(library);
  const [template, choose] = useState(blueprints[0]);
  const [picking, pick] = useState(false);
  const [added, include] = useState<string[]>([]);
  const available = profiles.status === "ready" ? profiles.values.profiles ?? [] : [];
  const members = [...(template?.members ?? [])];
  for (const id of added) {
    const profile = available.find(p => p.id === id);
    if (profile) members.push(persistentMemberSchema.parse({ ...profile, reportsTo: members[0]?.id }));
  }
  function start() {
    setCreating(true); setName(blueprints[0]!.name); setRepo(""); setFormError("");
    choose(blueprints[0]); include([]); pick(false);
  }
  const [importJson, setImportJson] = useState("");
  const [formError, setFormError] = useState("");

  const query = useQuery({
    queryKey: ["agentmesh", host.id, teamsListRpc.name],
    queryFn: () => listTeams({}),
    retry: false, gcTime: 0, refetchInterval: 15_000,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["agentmesh", host.id, teamsListRpc.name] });

  const createMut = useMutation({
    mutationFn: (payload: Parameters<typeof saveTeam>[0]) => saveTeam(payload),
    onSuccess: () => { setCreating(false); setName(""); setRepo(""); setFormError(""); void invalidate(); },
    onError: () => setFormError("Check team name, slug, and repository ID (host/owner/repo)."),
  });

  const importMut = useMutation({
    mutationFn: (raw: unknown) => importTeam({ raw }),
    onSuccess: () => { setImporting(false); setImportJson(""); setFormError(""); void invalidate(); },
    onError: () => setFormError("Paste valid paseo-agent-team JSON from .agents/teams/."),
  });

  const resolveMut = useMutation({
    mutationFn: (input: Parameters<typeof resolveConflict>[0]) => resolveConflict(input),
    onSuccess: () => { void invalidate(); },
  });

  const detail = { color: colors.foregroundMuted, fontSize: fontSize?.sm ?? 12 };
  const strong = { color: colors.foreground, fontSize: fontSize?.base ?? 14, fontWeight: "600" as const };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 8 };
  const teams = query.data?.teams ?? [];
  const conflicts = query.data?.conflicts ?? [];
  const creating = createRequested ?? (query.isSuccess && !teams.length && !importing && !props.runs.length);

  if (query.isPending) return <Text style={detail}>Loading teams…</Text>;
  if (query.isError) return <View style={{ gap: 12 }}>
    <Text style={detail}>Team library unavailable. Check your connection.</Text>
    {props.createRun}
  </View>;

  return <View style={{ gap: 10 }}>
    {conflicts.map(conflict => <AccentCard key={conflict.entityId + ":" + conflict.field} theme={theme} tone="accent">
      <MicroLabel theme={theme} tone="accent">Team-state edit conflict (ADR-0007)</MicroLabel>
      <Text style={strong}>{conflict.entityId} · {conflict.field}</Text>
      <Text style={detail}>Concurrent edits arrived from multiple mesh machines. Arrival order never wins — choose which value to keep:</Text>
      <View style={row}>
        {conflict.competing.map(option => <PulseButton
          key={option.changeId}
          theme={theme}
          compact
          disabled={!!stale || resolveMut.isPending}
          label={`Keep ${String(option.value)} (${option.authorPeerId})`}
          onPress={() => resolveMut.mutate({
            entityId: conflict.entityId,
            field: conflict.field,
            parents: conflict.competing.map(c => c.changeId),
            value: option.value,
          })}
        />)}
      </View>
    </AccentCard>)}

    <View style={{ gap: 14 }}>
      {!creating && !importing && <Roster {...props} teams={teams} pending={createMut.isPending}
        save={async input => { await createMut.mutateAsync(input); }}
        teamActions={<View style={row}>
          <PulseButton theme={theme} compact disabled={!!stale} label="New team" icon="Plus"
            onPress={start} />
          <PulseButton theme={theme} compact disabled={!!stale} label="Import team" icon="Folder"
            onPress={() => { setImporting(true); setFormError(""); }} />
        </View>} />}
      {(creating || importing) && <View style={row}>
        <PulseButton theme={theme} compact label="Back to teams" icon="ArrowLeft"
          onPress={() => { setCreating(false); setImporting(false); setFormError(""); }} />
        <Text style={strong}>{creating ? "New team" : "Import team"}</Text>
      </View>}

      {!teams.length && !creating && !importing && query.isSuccess &&
        <Text style={detail}>Start with a template or choose members from your library.</Text>}

      {creating && <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 20 }}>
        <View style={{ gap: 10, flex: layout.compact ? undefined : 1 }}>
          <Text style={strong}>{teams.length ? "Build your team" : "Build your first team"}</Text>
          {blueprints.map(bp => <PulseButton key={bp.slug} theme={theme} compact selected={template === bp}
            label={bp.name + " · " + bp.summary} onPress={() => { if (name === template?.name) setName(bp.name); choose(bp); }} />)}
          <PulseButton theme={theme} compact selected={!template} label="Library members only"
            onPress={() => { if (name === template?.name) setName(""); choose(undefined); pick(true); }} />
          <PulseButton theme={theme} compact label={picking ? "Done choosing" : "Choose members"} onPress={() => pick(!picking)} />
          {picking && !available.length && <Text style={detail}>Create a profile in Member library first.</Text>}
          {picking && available.map(p => <PulseButton key={p.id} theme={theme} compact label={p.name}
            selected={added.includes(p.id)} onPress={() => include(added.includes(p.id) ? added.filter(id => id !== p.id) : [...added, p.id])} />)}
          {!template && <Text style={detail}>The first member you choose will lead this team.</Text>}
        <TextInput accessibilityLabel="Persistent team name" value={name} onChangeText={setName}
          placeholder="Team name (e.g. Core Engineering)" placeholderTextColor={colors.foregroundMuted}
          style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14, padding: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface0 }} />
        <TextInput accessibilityLabel="Repository ID" value={repo} onChangeText={setRepo}
          placeholder="Optional repository ID (e.g. github.com/acme/checkout-api)" placeholderTextColor={colors.foregroundMuted}
          style={{ color: colors.foreground, fontSize: fontSize?.base ?? 14, padding: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface0 }} />
        <PulseButton theme={theme} primary compact disabled={!!stale || !members.length || !name.trim() || createMut.isPending || added.some(id => !available.some(p => p.id === id))}
          label={createMut.isPending ? "Saving team…" : "Create team"}
          onPress={() => {
            const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "team";
            createMut.mutate({
              slug,
              name: name.trim(),
              leadMemberId: members[0]!.id,
              process: ["plan", "build", "verify"],
              defaultTools: ["git"],
              defaultSkills: [],
              repositories: repo.trim() ? [repo.trim().toLowerCase()] : [],
              members,
            });
          }} />
        </View>
        <View style={{ flex: layout.compact ? undefined : 1, backgroundColor: colors.surface1, borderRadius: 14,
          padding: 20, alignItems: "center", justifyContent: "center", gap: 14 }}>
          <Text style={detail}>Team preview</Text>
          {members[0] && <View style={{ padding: 12, backgroundColor: colors.surface2, borderRadius: 10 }}>
            <Text style={strong}>{members[0].name}</Text><Text style={detail}>Team lead</Text>
          </View>}
          {members.length > 1 && <>
            <View style={{ width: 1, height: 20, backgroundColor: colors.border }} />
            <View style={{ ...row, justifyContent: "center", borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 }}>
              {members.slice(1).map(m => <View key={m.id} style={{ padding: 12, borderRadius: 10, backgroundColor: colors.surface2 }}>
                <Text style={strong}>{m.name}</Text>{m.role && <Text style={detail}>{m.role}</Text>}
              </View>)}
            </View>
          </>}
        </View>
      </View>}

      {importing && <View style={{ gap: 8, paddingTop: 6, borderTopWidth: 1, borderColor: colors.border }}>
        <Text style={detail}>One-time import from paseo-agent-team JSON (.agents/teams/). Imported teams are stored in team state and not kept in sync with those files.</Text>
        <TextInput accessibilityLabel="paseo-agent-team JSON" value={importJson} onChangeText={setImportJson} multiline
          placeholder='{"name":"Core","orchestrator":"lead","roles":[{"id":"lead","name":"Lead","provider":"claude"}]}'
          placeholderTextColor={colors.foregroundMuted}
          style={{ color: colors.foreground, fontSize: fontSize?.sm ?? 12, fontFamily: "monospace", minHeight: 72, padding: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface0 }} />
        <PulseButton theme={theme} primary compact disabled={!importJson.trim() || importMut.isPending}
          label={importMut.isPending ? "Importing…" : "Import team once"}
          onPress={() => {
            try { importMut.mutate(JSON.parse(importJson)); }
            catch { setFormError("Invalid JSON syntax."); }
          }} />
      </View>}

      {!teams.length && !creating && !importing && props.createRun}
      {!!formError && <Text style={{ color: colors.statusDanger, fontSize: fontSize?.sm ?? 12 }}>{formError}</Text>}
    </View>
  </View>;
}
