import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { trustRpc, type Link } from "../shared/trust";
import type { Peer } from "../shared/discovery";

export type Relationships = { links: Link[]; projects: string[]; refreshLinks: () => Promise<unknown> };

export function relationship(peer: Peer, links: Link[]) {
  const rows = links.filter(r => r.peerId === peer.peerId);
  return rows.find(r => r.state === "trusted") ?? rows.find(r => r.state === "connected") ?? rows[0];
}

export function linkLabel(link?: Link) {
  if (link?.state === "denied") return "Access denied";
  if (link?.phase === "incoming") return "Trust request";
  if (link?.state === "offline") return "Offline";
  if (link?.phase === "outgoing") return "Awaiting approval";
  if (link?.state === "trusted") return "Trusted";
  return link ? "Connected" : "Discovered";
}

type Props = Relationships & Pick<PluginSurfaceProps, "theme"> & {
  local: string; peerId: string; service: string; link?: Link; advertised: boolean;
};

export function TrustControls({ theme: { colors }, local, peerId, service, link, projects, refreshLinks, advertised }: Props) {
  const change = useRpc(trustRpc);
  const [review, show] = useState(false);
  const [selected, allow] = useState<string[]>([]);
  const [pending, busy] = useState(false);
  const [error, fail] = useState(false);
  const managing = link?.state === "trusted";
  const incoming = link?.phase === "incoming";
  const grant = selected.filter(id => projects.includes(id));
  const detail = { color: colors.foregroundMuted, fontSize: 13 };
  type Action = Parameters<typeof change>[0]["action"];
  async function run(action: Action) {
    busy(true);
    fail(false);
    try {
      await change({ local, peerId, service, action, requestId: link?.requestId,
        ...((action === "approve" || action === "request" || action === "access") && { projects: grant }) });
      show(false);
    } catch { fail(true); }
    finally { await refreshLinks(); busy(false); }
  }
  const button = (title: string, action: Action | (() => void), primary = false) =>
    <Pressable accessibilityRole="button" disabled={pending} onPress={typeof action === "string" ? () => run(action) : action}
      style={{ backgroundColor: primary ? colors.accent : colors.surface2, justifyContent: "center", alignItems: "center",
        borderRadius: 9, minHeight: 44, opacity: pending ? 0.5 : 1, paddingHorizontal: 12 }}>
      <Text style={{ fontSize: 14, fontWeight: "600", color: primary ? colors.accentForeground ?? colors.surface0 : colors.foreground }}>{title}</Text>
    </Pressable>;
  return <View style={{ gap: 8 }}>
    <Text selectable style={detail}>This machine · {local}</Text>
    {link?.state === "denied" ? <Text style={{ ...detail, color: colors.statusWarning }}>Connection denied. Verify the peer ID and mesh policy with the owner.</Text> :
      link?.state === "offline" ? <Text style={detail}>No current proof of connection. Check both bridges and the advertised service.</Text> :
      !link ? <Text style={detail}>Advertised only. Check this bridge before requesting trust.</Text> :
      link.state === "trusted" ? <Text style={detail}>Both machines confirmed trust. Project access and native pairing are separate.</Text> :
      <Text style={detail}>{incoming ? "The other owner requested trust." : "Mutual trust is unconfirmed."}</Text>}
    {!!link?.projects.length && <Text style={{ ...detail, color: colors.statusWarning }}>
      Codex Full Access on this machine · {link.projects.filter(id => projects.includes(id)).join(", ") || "Disabled by policy"} · requires current mutual trust
    </Text>}
    {review ? <>
      <Text style={{ color: colors.foreground, fontSize: 14 }}>Verify both IDs with the owner. Trust applies only to this pair and service.</Text>
      {!!projects.length && <>
        <Text style={{ ...detail, color: colors.statusWarning }}>Optional · Let this peer start Codex with Full Access on this machine without further prompts. The project selects eligible tasks. Commands can access other files and the network.</Text>
        {projects.map(id => <Pressable key={id} accessibilityRole="checkbox" accessibilityState={{ checked: grant.includes(id) }}
          style={{ justifyContent: "center", minHeight: 44 }} onPress={() => allow(grant.includes(id) ? grant.filter(p => p !== id) : [...grant, id])}>
          <Text style={{ color: colors.foreground, fontSize: 14 }}>{grant.includes(id) ? "☑" : "☐"} Full Access · {id}</Text>
        </Pressable>)}
      </>}
      {managing ? button("Save project access", "access", true) :
        button(incoming ? "Approve trust" : "Request trust", incoming ? "approve" : "request", true)}
      {button("Cancel", () => { show(false); allow([]); })}
    </> : <>
      {advertised && button("Check connection", "check", !link || link.state === "offline")}
      {advertised && (incoming || (link?.state === "connected" && link.phase === "none")) &&
        button("Review trust", () => show(true), true)}
      {managing && (projects.length > 0 || !!link.projects.length) &&
        button("Manage Full Access", () => { allow(link.projects); show(true); })}
      {link?.requestId && button(incoming ? "Decline" : link.phase === "outgoing" ? "Withdraw request" : "Revoke trust", incoming ? "decline" : "revoke")}
    </>}
    {pending && <Text style={detail}>Checking relationship…</Text>}
    {error && <Text style={{ ...detail, color: colors.statusDanger }}>Could not confirm the change. Review the latest identity, service and permissions.</Text>}
    {link?.history.slice(-3).reverse().map(item => <Text key={item.at + item.event} style={detail}>
      {item.event} · {new Date(item.at).toLocaleString()}
    </Text>)}
  </View>;
}
