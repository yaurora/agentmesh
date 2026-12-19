import { useState } from "react";
import { defineSettings } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { z } from "zod";
import { PulseButton, type Theme } from "./pulse";

const alias = z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/);
const names = defineSettings({
  id: "machine-names", scope: "device", version: 1,
  schema: z.strictObject({ entries: z.array(z.strictObject({
    peerId: z.string().regex(/^[\w-]{1,128}$/), name: alias,
  })).default([]) }),
});

export function useNames() {
  const settings = useSettings(names);
  const entries = settings.status === "ready" ? settings.values.entries ?? [] : [];
  return {
    aliases: new Map(entries.map(item => [item.peerId, item.name])),
    saving: settings.saving,
    async save(peerId: string, name?: string) {
      if (settings.status !== "ready" || settings.saving) return false;
      const next = entries.filter(item => item.peerId !== peerId);
      if (name) next.push({ peerId, name });
      return settings.save({ entries: next }, settings.revision);
    },
  };
}

export function RenameMachine({ theme, peerId, reported, preferences }: {
  theme: Theme; peerId: string; reported: string; preferences: ReturnType<typeof useNames>;
}) {
  const [draft, edit] = useState<string>();
  const [error, fail] = useState(false);
  const current = preferences.aliases.get(peerId);
  const style = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  const parsed = alias.safeParse(draft);
  async function save(value?: string) {
    const ok = await preferences.save(peerId, value);
    fail(!ok);
    if (ok) edit(undefined);
  }
  return <View style={{ gap: 6 }}>
    {(current || draft !== undefined) && <Text selectable style={style}>Reported name · {reported} · {peerId}</Text>}
    {draft === undefined ? <PulseButton compact theme={theme} label="Rename machine" icon="Pencil"
      onPress={() => { fail(false); edit(current ?? reported); }} /> : <>
      <Text style={style}>Friendly name · Only on this device</Text>
      <TextInput accessibilityLabel="Friendly name" value={draft} onChangeText={edit}
        style={{ ...style, color: theme.colors.foreground, padding: 10, backgroundColor: theme.colors.surface2, borderRadius: 8 }} />
      {!parsed.success && <Text style={style}>Enter a name of 1 to 64 characters.</Text>}
      {error && <Text style={style}>Name could not be saved. Check device settings and retry.</Text>}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <PulseButton theme={theme} compact primary label="Save name" disabled={!parsed.success || preferences.saving}
          onPress={() => parsed.success && void save(parsed.data)} />
        <PulseButton theme={theme} compact label="Cancel" disabled={preferences.saving} onPress={() => edit(undefined)} />
        <PulseButton theme={theme} compact label="Use reported name" disabled={preferences.saving} onPress={() => void save()} />
      </View>
    </>}
  </View>;
}
