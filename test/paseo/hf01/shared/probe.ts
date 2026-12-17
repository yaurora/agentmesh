import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(256);
const response = z.strictObject({ serverId: id, nonce: z.uuid() });
export const challenge = defineRpc({
  name: "trial.challenge",
  input: z.strictObject({}),
  output: response,
});
export const answer = defineRpc({
  name: "trial.answer",
  input: z.strictObject({ sender: id, recipient: id, nonce: z.uuid() }),
  output: response,
});
