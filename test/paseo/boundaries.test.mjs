import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("the plugin gate rejects type leaks, mixed runtimes, forbidden modules and DOM markup", t => {
  const cwd = mkdtempSync(join(tmpdir(), "mesh-audit-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const plugin = join(cwd, "packages/paseo-plugin");
  for (const dir of ["client", "server", "shared"]) mkdirSync(join(plugin, dir), { recursive: true });
  const audit = () => execFileSync(process.execPath, [resolve("scripts/check-paseo.mjs")], { cwd, stdio: "pipe" });
  writeFileSync(join(plugin, "index.client.tsx"), 'import "./client/view";');
  writeFileSync(join(plugin, "client/view.tsx"), 'import { Text } from "react-native";');
  writeFileSync(join(plugin, "index.server.ts"), 'import "./server/node";');
  writeFileSync(join(plugin, "server/node.ts"), 'import "node:os";');
  audit();
  for (const [file, source] of [
    ["shared/leak.ts", 'import type { X } from "../server/node";'],
    ["server/leak.ts", 'export * from "../client/view";'],
    ["client/leak.ts", 'import("node:fs");'],
    ["client/leak.tsx", 'const bad = <div />;'],
    ["shared/leak.ts", 'window.alert("bad");'],
    ["extra.ts", "export const root = true;"],
  ]) {
    writeFileSync(join(plugin, file), source);
    assert.throws(audit, error => error.stderr.toString().includes(file), file);
    rmSync(join(plugin, file));
  }
});

test("the core gate fails closed on missing sources and rejects host imports", t => {
  const cwd = mkdtempSync(join(tmpdir(), "mesh-core-audit-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const audit = () => execFileSync(process.execPath, [resolve("scripts/check-core-imports.mjs")], { cwd, stdio: "pipe" });
  assert.throws(audit, /No core sources/);
  const src = join(cwd, "packages/mesh-core/src");
  mkdirSync(src, { recursive: true });
  const file = join(src, "index.ts");
  writeFileSync(file, 'import "node:http";');
  audit();
  writeFileSync(file, 'import type { PluginServerContext } from "@getpaseo/plugin/server";');
  assert.throws(audit, /disallowed import/);
});
