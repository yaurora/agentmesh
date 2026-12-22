import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentMeshClient } from "../src/index.js";

test("Windows TCP preflight classifies failures without reading credentials or connecting", async t => {
  const dataDir = await fs.mkdtemp(join(tmpdir(), "private-path-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const files = ["api-token", "mesh-client-key.pem", "mesh-client.pem", "mesh-ca.pem"].map(name => join(dataDir, name));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const { execFile } = childProcess;
  const { open } = fs;
  const { get } = https;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    Object.assign(childProcess, { execFile });
    Object.assign(fs, { open });
    Object.assign(https, { get });
    syncBuiltinESMExports();
  });

  // Replace the function itself so promisify cannot call execFile's native custom implementation.
  let failure: { code: number | string | null; killed?: boolean; signal?: string } | undefined;
  const batches: NodeJS.ProcessEnv[] = [];
  let reads = 0;
  let requests = 0;
  Object.assign(childProcess, {
    execFile(_file: string, _args: string[], options: childProcess.ExecFileOptions, callback: (error: Error | null) => void) {
      batches.push(options.env!);
      const details = dataDir + " S-1-5-21-private";
      callback(failure ? Object.assign(new Error(details), failure, { stdout: details, stderr: details }) : null);
    },
  });
  Object.assign(fs, { open() { reads++; throw new Error("Read blocked"); } });
  Object.assign(https, { get() { requests++; throw new Error("HTTP blocked"); } });
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { value: "win32" });

  async function denied(message: string, error?: typeof failure, directory = dataDir) {
    const client = new AgentMeshClient({ transport: "tcp", dataDir: directory });
    failure = error;
    batches.length = 0;
    await assert.rejects(client.refresh(), { code: "PERMISSIONS", message });
    assert.equal(batches.length, error ? 1 : 0);
    if (error) {
      assert.deepEqual(JSON.parse(batches[0]!.MESH_CREDENTIAL_FILES!), files);
      assert.equal(batches[0]!.MESH_NEW_FILE, "no");
    }
    assert.equal(reads, 0);
    assert.equal(requests, 0);
  }

  for (const path of files) await fs.writeFile(path, "");
  await denied("PowerShell was not found. Windows credential permissions could not be verified.", { code: "ENOENT" });
  await denied("PowerShell timed out while checking Windows credential permissions.", { code: null, killed: true, signal: "SIGTERM" });
  await denied("PowerShell could not check Windows credential permissions.", { code: 1 });
  await denied("PowerShell could not check Windows credential permissions.", { code: 116 });
  await denied("api-token is not owned by the current Windows user.", { code: 100 });
  await denied("mesh-client-key.pem allows access by another Windows account or group.", { code: 105 });
  await denied("mesh-client.pem has no Allow rule for the current Windows user.", { code: 110 });
  await denied("Cannot read the Windows ACL for mesh-ca.pem.", { code: 115 });

  await denied("Cannot find the node data directory. Check the selected directory.", undefined, join(dataDir, "absent"));
  await fs.unlink(files[3]!);
  await denied("Missing mesh-ca.pem. Check the node data directory.");
  await fs.mkdir(files[3]!);
  await denied("mesh-ca.pem must be a regular file. Check the node data directory.");
});
