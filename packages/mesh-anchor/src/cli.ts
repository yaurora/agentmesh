#!/usr/bin/env node
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ClassAHandoff, DeliveryAnchor, ensureOwnerDirectory, FileAnchorStorage, InstallationIdentity, readOwnerFile, startAnchorServer, writeOwnerBytes } from "@agentmesh/core";
import { readRaftBinding } from "./raft-binding.js";
import { configSchema, deploymentTemplates, generateAnchorNodeConfig } from "./config.js";

export async function runCli(argv: string[], output: (line: string) => void = console.log, signal?: AbortSignal) {
  const [command, ...args] = argv;
  const { values } = parseArgs({ args, options: {
    "data-dir": { type: "string" }, "peer-id": { type: "string" }, port: { type: "string" },
    operator: { type: "string", multiple: true },
  } });
  if (!values["data-dir"] || !["init-config", "start", "status", "bind-raft"].includes(command ?? "")) {
    throw new Error("Expected init-config, bind-raft, start or status and --data-dir.");
  }
  const dataDir = resolve(values["data-dir"]);
  const path = join(dataDir, "anchor.json");
  if (command === "init-config") {
    const config = configSchema.parse({ anchorPeerId: values["peer-id"], port: Number(values.port ?? "8790"),
      operators: values.operator?.map(pair => pair.split("=")) });
    const files = {
      "agentmesh-node.yaml": generateAnchorNodeConfig(dataDir, config.port),
      ...deploymentTemplates(dataDir), "anchor.json": JSON.stringify(config),
    };
    await ensureOwnerDirectory(dataDir);
    const identity = await InstallationIdentity.open(dataDir);
    for (const [name, body] of Object.entries(files)) {
      if (!await writeOwnerBytes(join(dataDir, name), Buffer.from(body), true)) {
        throw new Error("Refusing to overwrite existing anchor configuration.");
      }
    }
    output(JSON.stringify({ initialized: true, anchorPeerId: config.anchorPeerId, publicKey: identity.publicKey }));
    return;
  }
  if (values.port || values.operator || values["peer-id"]) throw new Error("Configuration options apply only to init-config.");
  const config = await readOwnerFile(path, configSchema, 65536);
  if (!config) throw new Error("Initialize the anchor first.");
  const binding = await readRaftBinding(dataDir);
  const settings = { ...config, operators: new Map(config.operators), dataDir };
  if (command === "bind-raft") {
    if (!binding) throw new Error("Missing owner-only raft.json.");
    const anchor = await DeliveryAnchor.open(settings);
    try {
      const handoff = await ClassAHandoff.provisionRaft(binding.assignment, binding.register);
      await handoff.manage(anchor);
      output(JSON.stringify({ bound: true, authority: "raft-2-of-3", taskId: binding.assignment.taskId }));
    } finally { await anchor.stop(); }
    return;
  }
  if (command === "status") {
    const state = await FileAnchorStorage.snapshot(dataDir);
    const lock = await lstat(join(dataDir, "anchor.lock")).catch(error => { if (error.code !== "ENOENT") throw error; });
    output(JSON.stringify({ anchorPeerId: config.anchorPeerId, port: config.port, locked: !!lock,
      authority: state.handoffId ? "managed" : binding ? "binding-required" : "local",
      goals: state.goals.length, tasks: state.tasks.length, runningAttempts: state.attempts.filter(a => a.status === "running").length }));
    return;
  }
  const handoff = binding && await ClassAHandoff.openRaft(binding.assignment, binding.register);
  const server = await startAnchorServer({ ...settings, ...(handoff ? { handoff } : {}) });
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  process.once("SIGINT", finish);
  process.once("SIGTERM", finish);
  signal?.addEventListener("abort", finish, { once: true });
  try {
    output(JSON.stringify({ listening: server.address.port, anchorPeerId: config.anchorPeerId }));
    if (!signal?.aborted) await stopped;
  } finally {
    process.off("SIGINT", finish);
    process.off("SIGTERM", finish);
    signal?.removeEventListener("abort", finish);
    await server.close();
  }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => "") === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch(() => {
    console.error("Anchor command failed. Check configuration, owner permissions, exclusive lock and any Raft binding.");
    process.exitCode = 1;
  });
}
