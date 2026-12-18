import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { pairedRpc, pairRpc, unpairRpc } from "../shared/pairing";

type Props = Pick<PluginScreenProps, "theme" | "host"> & { peerId: string; service: string; trusted: boolean; canRequest?: boolean };

export function PairHostButton({ peerId, service, host, theme, trusted, canRequest = true }: Props) {
  const list = useRpc(pairedRpc);
  const pair = useRpc(pairRpc);
  const unpair = useRpc(unpairRpc);
  const toast = useToast();
  const [mismatch, setMismatch] = useState<{ serverId: string; confirmationId: string }>();
  const [failure, report] = useState("");
  const [busy, setBusy] = useState(false);
  const registrations = useQuery({
    queryKey: ["agentmesh", host.id, pairedRpc.name], queryFn: () => list({}), retry: false, gcTime: 0,
  });
  const paired = registrations.data?.peerIds.includes(peerId);
  const change = async (action: "pair" | "unpair" | "confirm") => {
    report("");
    setBusy(true);
    try {
      if (action === "unpair") await unpair({ peerId });
      else {
        if (action === "confirm" && !mismatch) return;
        const result = await pair({ peerId, service, ...(action === "confirm"
          ? { confirmServerId: mismatch!.serverId, confirmationId: mismatch!.confirmationId } : {}) });
        if (result.status === "unavailable") {
          setMismatch(undefined);
          report({
            policy: "Check that the other machine allows native access for this peer or its verified role.",
            discovery: "This service is no longer advertised. Refresh the machine list.",
            connection: "Could not reach the pairing service. Check the remote node and its access policy.",
            offer: "The pairing link was invalid. Check the remote relay or Tailscale address.",
          }[result.reason]);
          return;
        }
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
      report("Could not update the Paseo registration. Verify the server identity and request a fresh link.");
    } finally { setBusy(false); }
  };
  const button = (label: string, action: "pair" | "unpair" | "confirm") =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={busy || !registrations.isSuccess}
      style={{ paddingVertical: 10 }} onPress={() => change(action)}>
      <Text style={{ color: action === "confirm" ? theme.colors.statusDanger : theme.colors.accentForeground,
        backgroundColor: action === "confirm" ? theme.colors.surface1 : theme.colors.accent,
        fontSize: theme.fontSize?.base ?? 14, padding: 10, borderRadius: 8 }}>{label}</Text>
    </Pressable>;
  if (!paired && !canRequest) return null;
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
    {registrations.isError && <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>Could not read registered hosts.</Text>}
    {!!failure && <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{failure}</Text>}
    {paired && <Text style={{ color: theme.colors.statusSuccess, fontSize: 13 }}>Paired with Paseo</Text>}
    {trusted && button(paired ? "Refresh Native Host" : "Pair Native Host", "pair")}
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
