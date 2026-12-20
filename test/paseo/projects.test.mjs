import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { serverHost } from "./host.mjs";

test("bind Git roots through Paseo, refuse collisions, invalid remotes and nested directories", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mesh-binding-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "checkout"), clone = join(root, "copy");
  const git = promisify(execFile);
  const opened = [];
  let failClone = true;
  const server = await serverHost(t, undefined, {
    async execCommand(bin, args, opts) {
      if (args.includes("clone")) {
        assert.equal(opts.env.GIT_TERMINAL_PROMPT, "0");
        assert.deepEqual(args.slice(-3), ["--", "https://example.org/acme/app.git", clone]);
        if (failClone) throw new Error("network down");
        return git("git", ["clone", "--", path, clone]);
      }
      return git(bin, args, opts);
    },
    paseo: {
      projects: { list: async () => ({ projects: opened }) },
      workspaces: { async open(directory) {
        const projectId = directory === path ? "checkout" : "copy";
        opened.push({ projectId, projectRootPath: directory, projectDisplayName: projectId });
        return { id: "ws", directory, projectId };
      } },
    },
  });
  const bind = input => server.rpc("mesh.bind-project", input);
  await assert.rejects(bind({ action: "link", path: root }));
  const created = await bind({ action: "create", path });
  assert.equal(created.projectId, "checkout");
  assert.equal(created.path, path);
  await assert.rejects(bind({ action: "create", path }));
  await git("git", ["remote", "add", "origin", "https://token@example.org/acme/app.git"], { cwd: path });
  assert.equal((await bind({ action: "link", path })).remote, "example.org/acme/app");
  await mkdir(join(path, "nested"));
  await assert.rejects(bind({ action: "link", path: join(path, "nested") }));
  await assert.rejects(bind({ action: "clone", path: clone, url: "https://token@example.org/acme/app.git" }));
  await assert.rejects(bind({ action: "clone", path: clone, url: "https://example.org/acme/app.git" }), /Git operation failed/);
  failClone = false;
  const copied = await bind({ action: "clone", path: clone, url: "https://example.org/acme/app.git" });
  assert.equal(copied.projectId, "copy");
  await assert.rejects(server.rpc("mesh.repository", { projectId: "checkout" }));
  await server.update({ allowedProjectIds: ["checkout"] });
  assert.equal((await server.rpc("mesh.repository", { projectId: "checkout" })).remote, "example.org/acme/app");
});
