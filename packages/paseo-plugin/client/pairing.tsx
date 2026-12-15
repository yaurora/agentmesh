import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { pairedRpc, pairRpc, unpairRpc } from "../shared/pairing";

type Props = Pick<PluginScreenProps, "theme" | "host"> & { peerId: string; service: string };

export function PairHostButton({ peerId, service, host, theme }: Props) {
  const list = useRpc(pairedRpc);
  const pair = useRpc(pairRpc);
  const unpair = useRpc(unpairRpc);
  const toast = useToast();
  const [mismatch, setMismatch] = useState<{ serverId: string; confirmationId: string }>();
  const [busy, setBusy] = useState(false);
  const registrations = useQuery({
    queryKey: ["agentmesh", host.id, pairedRpc.name], queryFn: () => list({}), retry: false, gcTime: 0,
  });
  const paired = registrations.data?.peerIds.includes(peerId);
  const change = async (action: "pair" | "unpair" | "confirm") => {
    setBusy(true);
    try {
      if (action === "unpair") await unpair({ peerId });
      else {
        if (action === "confirm" && !mismatch) return;
        const result = await pair({ peerId, service, ...(action === "confirm"
          ? { confirmServerId: mismatch!.serverId, confirmationId: mismatch!.confirmationId } : {}) });
        if (result.status === "server_id_mismatch") {
          setMismatch(result);
          return;
        }
      }
      setMismatch(undefined);
      await registrations.refetch();
      toast.show(action === "unpair" ? "Host unpaired" : "Host registered", { variant: "success" });
    } catch {
      setMismatch(undefined);
      toast.error("Could not update the native host. Check peer policy and identity, then refresh the offer.");
    } finally { setBusy(false); }
  };
  const button = (label: string, action: "pair" | "unpair" | "confirm") =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={busy}
      style={{ paddingVertical: 10 }} onPress={() => change(action)}>
      <Text style={{ color: action === "confirm" ? theme.colors.statusDanger : theme.colors.accentForeground,
        backgroundColor: action === "confirm" ? theme.colors.surface1 : theme.colors.accent,
        fontSize: theme.fontSize?.base ?? 14, padding: 10, borderRadius: 8 }}>{label}</Text>
    </Pressable>;
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
    {button(paired ? "Refresh Native Host" : "Pair Native Host", "pair")}
    {paired && button("Unpair", "unpair")}
    <Modal title="Server identity changed" open={!!mismatch} onOpenChange={open => { if (!open) setMismatch(undefined); }}>
      <Modal.Content>
        <Text selectable style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
          Verify the new server ID with the operator of {peerId} before replacing its saved identity. New ID · {mismatch?.serverId}
        </Text>
        {button("Replace verified identity", "confirm")}
      </Modal.Content>
    </Modal>
  </View>;
}
