import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { trustRpc, type Link, type SharedProject, type TrustLevel } from "../shared/trust";
import type { Peer } from "../shared/discovery";

export type Relationships = {
  links: Link[]; projects: SharedProject[]; projectsUnavailable: boolean; unattended: boolean; refreshLinks: () => Promise<unknown>;
};

export function relationship(peer: Peer, links: Link[]) {
  const rows = links.filter(r => r.peerId === peer.peerId);
  return rows.find(r => r.state === "trusted") ?? rows.find(r => r.phase === "incoming") ?? rows.find(r => r.state === "connected") ?? rows[0];
}

export function linkLabel(link?: Link) {
  if (link?.state === "denied") return "Can't connect";
  if (link?.phase === "incoming") return "Wants to connect";
  if (link?.state === "offline") return "Offline";
  if (link?.phase === "outgoing") return "Waiting for reply";
  if (link?.state === "trusted") return "Connected";
  return "Available";
}

export const levels: Record<TrustLevel, { title: string; body: string }> = {
  approval: { title: "Ask before each task", body: "Either machine can send tasks. Each task waits for approval on the machine that runs it." },
  unattended: { title: "Run tasks without asking",
    body: "Tasks in shared projects start right away with Codex Full Access. Their commands can reach other files and the network." },
};

type Props = Relationships & Pick<PluginSurfaceProps, "theme"> & {
  local: string; peerId: string; name: string; service: string; link?: Link; advertised: boolean;
};

type Sheet = "connect" | "share" | undefined;

export function TrustControls({ theme: { colors }, local, peerId, name, service, link, projects, projectsUnavailable, unattended, refreshLinks, advertised }: Props) {
  const change = useRpc(trustRpc);
  const incoming = link?.phase === "incoming";
  const connected = link?.state === "trusted";
  const [sheet, open] = useState<Sheet>();
  const [level, choose] = useState<TrustLevel>(link?.level ?? "approval");
  const [selected, pick] = useState<string[]>(() => incoming ? link.suggested : link?.projects ?? []);
  const [pending, busy] = useState(false);
  const [error, fail] = useState<string>();
  const known = selected.filter(id => projects.some(p => p.id === id));
  const projectName = (id: string) => projects.find(p => p.id === id)?.name ?? "A project that no longer exists";
  const text = { color: colors.foreground, fontSize: 14 };
  const detail = { color: colors.foregroundMuted, fontSize: 13 };
  const strong = { ...text, fontWeight: "600" as const };
  type Action = Parameters<typeof change>[0]["action"];
  async function run(action: Action, extra: { projects?: string[]; level?: TrustLevel } = {}) {
    busy(true);
    fail(undefined);
    try {
      await change({ local, peerId, service, action, requestId: link?.requestId, ...extra });
      open(undefined);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      fail(/refused/i.test(message) ? "Your mesh doesn't let these machines talk yet. Ask your mesh administrator to allow Paseo between them."
        : /did not answer|wait/i.test(message) ? name + " didn't answer. Make sure Paseo is open there, then try again."
          : /later|declined/i.test(message) ? name + " declined recently. Try again in a few minutes."
            : "That didn't work. Refresh and try again.");
    } finally { await refreshLinks(); busy(false); }
  }
  const button = (title: string, press: () => void, primary = false, danger = false) =>
    <Pressable key={title} accessibilityRole="button" accessibilityLabel={title} disabled={pending} onPress={press}
      style={{ backgroundColor: primary ? colors.accent : colors.surface2, justifyContent: "center", alignItems: "center",
        borderRadius: 9, minHeight: 44, opacity: pending ? 0.5 : 1, paddingHorizontal: 14, flexGrow: 1 }}>
      <Text style={{ fontSize: 14, fontWeight: "600", color: primary ? colors.accentForeground ?? colors.surface0 : danger ? colors.statusDanger : colors.foreground }}>
        {title}
      </Text>
    </Pressable>;
  const actions = (...items: React.ReactNode[]) => <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{items}</View>;
  const radio = (value: TrustLevel, disabled = false) => <Pressable key={value} accessibilityRole="radio" disabled={disabled}
    accessibilityState={{ checked: level === value, disabled }} onPress={() => choose(value)}
    style={{ flexDirection: "row", gap: 10, padding: 10, borderRadius: 10, opacity: disabled ? 0.5 : 1,
      borderWidth: 1, borderColor: level === value ? colors.accent : colors.border }}>
    <Text style={{ ...text, color: level === value ? colors.accent : colors.foregroundMuted }}>{level === value ? "◉" : "○"}</Text>
    <View style={{ flex: 1, gap: 2 }}>
      <Text style={strong}>{levels[value].title}</Text>
      <Text style={detail}>{levels[value].body}</Text>
    </View>
  </Pressable>;
  const picker = (hint: string) => <View style={{ gap: 4 }}>
    <Text style={strong}>Projects {name} can use on this machine</Text>
    <Text style={detail}>{hint}</Text>
    {projectsUnavailable && <Text style={{ ...detail, color: colors.statusWarning }}>Couldn't load projects on this machine. Close and try again.</Text>}
    {!projectsUnavailable && !projects.length && <Text style={detail}>Add a project in Paseo first. You can share it later.</Text>}
    {projects.map(project => {
      const checked = known.includes(project.id);
      return <Pressable key={project.id} accessibilityRole="checkbox" accessibilityState={{ checked }} accessibilityLabel={project.name}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
        onPress={() => pick(checked ? known.filter(id => id !== project.id) : [...known, project.id])}>
        <Text style={text}>{checked ? "☑" : "☐"}</Text>
        <Text style={{ ...text, flex: 1 }}>{project.name}</Text>
        {incoming && link.suggested.includes(project.id) && <Text style={detail}>Same repository</Text>}
      </Pressable>;
    })}
  </View>;
  const card = { gap: 10, padding: 14, borderRadius: 12, backgroundColor: colors.surface2 };
  const shared = (link?.projects ?? []).map(projectName);
  const levelNote = !unattended && level === "unattended" &&
    <Text style={{ ...detail, color: colors.statusWarning }}>
      This machine will still ask before each task until Codex is the default provider in Agent Mesh settings and unmatched tools are allowed.
    </Text>;

  let body: React.ReactNode;
  if (sheet === "connect") body = <View style={card}>
    <Text style={strong}>Connect to {name}</Text>
    <Text style={detail}>{name} gets a request to accept or decline. The same trust applies in both directions.</Text>
    {radio("approval")}
    {radio("unattended")}
    {levelNote}
    {picker("Optional. Tasks from " + name + " can only run in projects you share. You can change this at any time.")}
    {actions(button(pending ? "Sending…" : "Send request", () => void run("connect", { level, projects: known }), true),
      button("Cancel", () => open(undefined)))}
  </View>;
  else if (sheet === "share" && link) body = <View style={card}>
    <Text style={strong}>Sharing with {name}</Text>
    {picker("Tasks from " + name + " can only run in these projects. Other machines keep their own lists.")}
    {link.level === "unattended" ? <>
      {radio("unattended")}
      {radio("approval")}
    </> : <Text style={detail}>To let tasks run without asking, disconnect and connect again.</Text>}
    {levelNote}
    {actions(button(pending ? "Saving…" : "Save", () => void run("access", { projects: known, level }), true),
      button("Cancel", () => { open(undefined); pick(link.projects); choose(link.level); }))}
  </View>;
  else if (incoming) body = <View style={{ ...card, borderLeftWidth: 3, borderColor: colors.accent }}>
    <Text style={strong}>{name} wants to connect</Text>
    <Text style={text}>{levels[link.level].title}</Text>
    <Text style={detail}>{levels[link.level].body}</Text>
    {link.level === "unattended" && !unattended && <Text style={{ ...detail, color: colors.statusWarning }}>
      This machine will still ask before each task until Codex is the default provider in Agent Mesh settings and unmatched tools are allowed.
    </Text>}
    {picker(link.suggested.length ? "Projects with the same repository are selected. You can share more or fewer."
      : "Optional. Without a shared project, " + name + " can see this machine but can't start tasks here.")}
    {actions(button(pending ? "Accepting…" : "Accept", () => void run("approve", { projects: known }), true),
      button("Decline", () => void run("decline")))}
  </View>;
  else if (link?.phase === "outgoing" && link.state !== "denied") body = <>
    <Text style={text}>Waiting for {name} to accept your request.</Text>
    <Text style={detail}>{levels[link.level].title}. You'll get a notification when {name} answers.</Text>
    {actions(button("Cancel request", () => void run("revoke")))}
  </>;
  else if (connected) body = <>
    <Text style={text}>Connected · {levels[link.level].title}</Text>
    <Text style={detail}>{shared.length ? "Shared with " + name + " · " + shared.join(", ")
      : "Nothing shared yet. " + name + " can see this machine but can't start tasks here."}</Text>
    {actions(button(shared.length ? "Change shared projects" : "Share projects", () => { pick(link.projects); choose(link.level); open("share"); }),
      button("Disconnect", () => void run("revoke"), false, true))}
  </>;
  else if (link?.state === "denied") body = <>
    <Text style={{ ...text, color: colors.statusWarning }}>Your mesh doesn't let these machines talk yet.</Text>
    <Text style={detail}>Ask your mesh administrator to allow Paseo between this machine and {name}.</Text>
    {actions(button("Try again", () => void run("check")))}
  </>;
  else if (link?.state === "offline" && (link.phase === "accepted" || link.phase === "mutual")) body = <>
    <Text style={text}>{name} isn't answering right now.</Text>
    <Text style={detail}>You're still connected. Make sure Paseo is open on {name}.</Text>
    {actions(button("Try again", () => void run("check")), button("Disconnect", () => void run("revoke"), false, true))}
  </>;
  else if (!advertised) body = <Text style={detail}>{name} isn't offering Paseo right now. Make sure Agent Mesh is running there.</Text>;
  else body = <>
    <Text style={detail}>Connect to send tasks between this machine and {name}.</Text>
    {actions(button("Connect", () => { choose("approval"); pick([]); open("connect"); }, true))}
  </>;
  return <View style={{ gap: 8 }}>
    {body}
    {pending && !sheet && <Text style={detail}>Working…</Text>}
    {error && <Text style={{ ...detail, color: colors.statusDanger }}>{error}</Text>}
  </View>;
}

export function TrustHistory({ theme: { colors }, link }: Pick<PluginSurfaceProps, "theme"> & { link?: Link }) {
  return <>{link?.history.slice(-5).reverse().map(item => <Text key={item.at + item.event} style={{ color: colors.foregroundMuted, fontSize: 13 }}>
    {item.event} · {new Date(item.at).toLocaleString()}
  </Text>)}</>;
}
