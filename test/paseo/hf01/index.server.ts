import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { answer, challenge } from "./shared/probe";

export default function contribute(server: PluginServerContext) {
  server.handle(challenge, async (_, { paseo }) => {
    const { self } = await paseo.hosts.list();
    return { serverId: self.serverId, nonce: randomUUID() };
  });
  server.handle(answer, async ({ sender, recipient, nonce }, { paseo }) => {
    const { self } = await paseo.hosts.list();
    if (self.serverId !== recipient || sender === recipient) throw new Error("Wrong trial destination.");
    return { serverId: self.serverId, nonce };
  });
  return () => {};
}
