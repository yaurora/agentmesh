import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { trustRpc, type Link, type SharedProject, type TrustLevel } from "../shared/trust";
import type { Peer } from "../shared/discovery";

export type Relationships = {
  links: Link[]; projects: SharedProject[]; projectsUnavailable: boolean; refreshLinks: () => Promise<unknown>;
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
  approval: { title: "Restricted access", body: "Choose which projects this machine may access in Projects." },
  unattended: { title: "Legacy Full Access",
    body: "Tasks in shared projects start right away with Codex Full Access. Their commands can reach other files and the network." },
};

type Props = Relationships & Pick<PluginSurfaceProps, "theme"> & {
  local: string; peerId: string; name: string; service: string; link?: Link; advertised: boolean;
};

type Sheet = "connect" | undefined;

export function TrustControls({ theme: { colors }, local, peerId, name, service, link, projects, refreshLinks, advertised }: Props) {
  const change = useRpc(trustRpc);
  const incoming = link?.phase === "incoming";
  const connected = link?.state === "trusted";
  const [sheet, open] = useState<Sheet>();
  const [pending, busy] = useState(false);
  const [error, fail] = useState<string>();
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
  const card = { gap: 10, padding: 14, borderRadius: 12, backgroundColor: colors.surface2 };
  const shared = (link?.projects ?? []).map(projectName);
  let body: React.ReactNode;
  if (sheet === "connect") body = <View style={card}>
    <Text style={strong}>Connect to {name}</Text>
    <Text style={detail}>Connecting grants no project access. Choose machines in the project overview.</Text>
    {actions(button(pending ? "Sending…" : "Send request", () => void run("connect", { level: "approval", projects: [] }), true),
      button("Cancel", () => open(undefined)))}
  </View>;
  else if (incoming) body = <View style={{ ...card, borderLeftWidth: 3, borderColor: colors.accent }}>
    <Text style={strong}>{name} wants to connect</Text>
    <Text style={text}>{levels[link.level].title}</Text>
    <Text style={detail}>{levels[link.level].body}</Text>
    <Text style={detail}>Accepting shares no projects.</Text>
    {actions(button(pending ? "Accepting…" : "Accept", () => void run("approve", { projects: [] }), true),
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
    {actions(button("Disconnect", () => void run("revoke"), false, true))}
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
    {actions(button("Connect", () => open("connect"), true))}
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
