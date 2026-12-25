import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { serverHost } from "./host.mjs";
import { clientHost, expectText, press, props, visible } from "./client-host.mjs";

const require = createRequire(import.meta.url);

// Minimal RFC 6455 WebSocket v=2 relay server (zero deps) for local fallback & P2P E2E tests.
async function startMockRelayV2(t) {
  const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  const rooms = new Map(); // key: `${serverId}\0${connectionId}` -> { server: Set, client: Set, pending: [] }

  function getRoom(key) {
    let r = rooms.get(key);
    if (!r) {
      r = { server: new Set(), client: new Set(), pending: [] };
      rooms.set(key, r);
    }
    return r;
  }

  function encodeWsFrame(payload, opcode = 0x02) {
    const len = payload.length;
    if (len < 126) {
      return Buffer.concat([Buffer.from([0x80 | opcode, len]), payload]);
    }
    if (len < 65_536) {
      const hdr = Buffer.allocUnsafe(4);
      hdr[0] = 0x80 | opcode;
      hdr[1] = 126;
      hdr.writeUInt16BE(len, 2);
      return Buffer.concat([hdr, payload]);
    }
    const hdr = Buffer.allocUnsafe(10);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
    return Buffer.concat([hdr, payload]);
  }

  const server = createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const role = url.searchParams.get("role");
    const serverId = url.searchParams.get("serverId");
    const connectionId = url.searchParams.get("connectionId");
    const key = req.headers["sec-websocket-key"];
    if (!key || (role !== "server" && role !== "client") || !serverId || !connectionId) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const roomKey = `${serverId}\0${connectionId}`;
    const room = getRoom(roomKey);
    const group = room[role];
    group.add(socket);

    if (role === "server" && room.pending.length > 0) {
      const flushed = room.pending.splice(0, room.pending.length);
      for (const frame of flushed) socket.write(encodeWsFrame(frame.payload, frame.opcode));
    }

    let buf = Buffer.alloc(0);
    socket.on("data", chunk => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) break;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const payload = Buffer.from(buf.subarray(offset, offset + len));
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(offset + len);

        if (opcode === 0x08) {
          socket.end();
          return;
        }
        if (opcode === 0x09) {
          socket.write(encodeWsFrame(payload, 0x0a));
          continue;
        }
        if (opcode !== 0x01 && opcode !== 0x02) continue;

        const targetRole = role === "server" ? "client" : "server";
        const targets = room[targetRole];
        if (role === "client" && targets.size === 0) {
          room.pending.push({ payload, opcode });
        } else {
          const out = encodeWsFrame(payload, opcode);
          for (const target of targets) {
            if (!target.destroyed) target.write(out);
          }
        }
      }
    });

    const cleanup = () => {
      group.delete(socket);
      if (room.server.size === 0 && room.client.size === 0) rooms.delete(roomKey);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `ws://127.0.0.1:${port}/ws`;
}

function loadTunnelModule() {
  const result = buildSync({
    entryPoints: ["packages/paseo-plugin/server/transfer-tunnel.ts"],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  const load = name => {
    if (name === "@agentmesh/core") return require("../../packages/mesh-core/dist/src/index.js");
    return require(name);
  };
  new Function("module", "require", result.outputFiles[0].text)(mod, load);
  return mod.exports;
}

function makeMaskedWsFrame(payload, opcode, fin = true) {
  const mask = randomBytes(4);
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.allocUnsafe(2);
    hdr[0] = (fin ? 0x80 : 0x00) | opcode;
    hdr[1] = 0x80 | len;
  } else if (len < 65_536) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = (fin ? 0x80 : 0x00) | opcode;
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.allocUnsafe(10);
    hdr[0] = (fin ? 0x80 : 0x00) | opcode;
    hdr[1] = 0x80 | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  return Buffer.concat([hdr, mask, masked]);
}

function loadTransferModule() {
  const result = buildSync({
    entryPoints: ["packages/paseo-plugin/server/transfer.ts"],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
  });
  const mod = { exports: {} };
  const load = name => {
    if (name === "@agentmesh/core") return require("../../packages/mesh-core/dist/src/index.js");
    return require(name);
  };
  new Function("module", "require", result.outputFiles[0].text)(mod, load);
  return mod.exports;
}

function makeMockRemoteHost({ serverId, paseoHome, projects = [], trackState }) {
  const createdWorkspaces = [];
  const archivedWorkspaces = [];
  const killedTerminals = [];
  return {
    createdWorkspaces,
    archivedWorkspaces,
    killedTerminals,
    api: {
      hosts: {
        list: async () => ({ self: { serverId, label: serverId }, hosts: [] }),
      },
      projects: {
        list: async () => ({ projects }),
      },
      workspaces: {
        list: async () => ({ entries: [] }),
        create: async input => {
          const id = `wks_${serverId}_${createdWorkspaces.length + 1}`;
          createdWorkspaces.push({ id, input });
          trackState?.createdWorkspaces?.push(id);
          return {
            id,
            current: () => ({ id, workspaceDirectory: input.source?.path ?? "." }),
            archive: async () => {
              archivedWorkspaces.push(id);
              trackState?.archivedWorkspaces?.push(id);
            },
          };
        },
      },
      terminals: {
        create: async opts => {
          const child = spawn(opts.command, opts.args, {
            env: { ...process.env, PASEO_HOME: paseoHome },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", chunk => { output += chunk; });
          child.stderr.on("data", chunk => { output += chunk; });
          return {
            id: `term_${child.pid}`,
            write: data => {
              if (!child.killed && child.stdin.writable) child.stdin.write(data);
              return data.length;
            },
            capture: async () => {
              const lines = output.split(/\r?\n/);
              return { terminalId: `term_${child.pid}`, lines, totalLines: lines.length, requestId: "req" };
            },
            kill: async () => {
              killedTerminals.push(child.pid);
              if (!child.killed) child.kill("SIGTERM");
            },
          };
        },
      },
      dispose: async () => {},
    },
  };
}

function makeHarness(t, { selfHome, remotes, projectsSelf = [], blocksList = [], options = {} }) {
  const { registerTransfer } = loadTransferModule();
  const rpcs = new Map();
  const serverCtx = {
    handle(contract, handler) {
      rpcs.set(contract.name, { contract, handler });
    },
  };
  const blocks = {
    list: async () => blocksList,
    isBlocked: async (serverId, refs) => {
      const keys = new Set(refs.filter(Boolean).map(r => r.trim().toLowerCase()));
      return blocksList.some(rule => rule.serverId === serverId && keys.has(rule.project.trim().toLowerCase()));
    },
  };
  const service = registerTransfer(serverCtx, blocks, {
    configPath: join(selfHome, "plugins", "agentmesh-v2", "transfer-config.json"),
    receiptsPath: join(selfHome, "plugins", "agentmesh-v2", "transfer-receipts.json"),
    inboxDir: join(selfHome, "plugins", "agentmesh-v2", "inbox"),
    binDir: join(selfHome, "plugins", "agentmesh-v2", "bin"),
    cfHomeDir: join(selfHome, "plugins", "agentmesh-v2", "cf-home"),
    directBindHost: "127.0.0.1",
    tunnelLauncherOverride: null,
    workerPollIntervalMs: 25,
    ...options,
  });
  t.after(() => service.dispose());

  const selfId = "srv_self";
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: selfId, label: "SelfMac" },
        hosts: Object.keys(remotes).map(id => ({
          serverId: id,
          label: id,
          status: "online",
          enabled: true,
          targetDescription: `relay://relay.paseo.sh:443/${id}`,
        })),
      }),
      client: async serverId => {
        const entry = remotes[serverId];
        if (!entry) throw new Error("Unknown host");
        return entry.api;
      },
    },
    projects: {
      list: async () => ({ projects: projectsSelf }),
    },
  };

  return {
    service,
    paseo,
    async rpc(name, input = {}) {
      const { contract, handler } = rpcs.get(name);
      const out = await handler(contract.input.parse(input), { paseo });
      return contract.output.parse(JSON.parse(JSON.stringify(out)));
    },
    async subscribe(name, onEvent) {
      const { contract, handler } = rpcs.get(name);
      const ac = new AbortController();
      const stop = await handler(contract.input.parse({}), {
        paseo,
        signal: ac.signal,
        push: async ev => onEvent(contract.event.parse(ev)),
      });
      return async () => {
        ac.abort();
        await stop?.();
      };
    },
  };
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

test("FT-1: direct loopback TCP push transfers >1 MiB multi-chunk file, verifies SHA-256, and cleans up", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-self-"));
  const peerHome = await mkdtemp(join(tmpdir(), "xfer-peer-"));
  const selfProj = await mkdtemp(join(tmpdir(), "xfer-proj-self-"));
  const peerProj = await mkdtemp(join(tmpdir(), "xfer-proj-peer-"));
  t.after(() => Promise.all([selfHome, peerHome, selfProj, peerProj].map(d => rm(d, { recursive: true, force: true }))));

  const payload = randomBytes(1_200_000);
  await mkdir(join(selfProj, "dist"), { recursive: true });
  await writeFile(join(selfProj, "dist", "build.bin"), payload);

  const macA = makeMockRemoteHost({
    serverId: "srv_mac_a",
    paseoHome: peerHome,
    projects: [{ projectId: "prj_1", projectDisplayName: "demo", projectRootPath: peerProj, projectKind: "git" }],
  });
  const h = makeHarness(t, {
    selfHome,
    remotes: { srv_mac_a: macA },
    projectsSelf: [{ projectId: "prj_1", projectDisplayName: "demo", projectRootPath: selfProj, projectKind: "git" }],
    options: {
      directCandidatesOverride: port => [{ ip: "127.0.0.1", port, kind: "direct" }],
    },
  });

  const events = [];
  const unsub = await h.subscribe("mesh.transfer-live", ev => events.push(ev));
  t.after(() => unsub());

  const res = await h.service.start({
    source: { scope: "project", serverId: "srv_self", project: "demo", relativePath: "dist/build.bin" },
    destination: { scope: "project", serverId: "srv_mac_a", project: "demo", relativePath: "out/build.bin" },
    overwrite: false,
    idempotencyKey: "ft1-direct-push",
    waitForCompletion: true,
    waitTimeoutMs: 30_000,
  }, h.paseo);

  assert.equal(res.ok, true);
  assert.equal(res.completed, true);
  assert.equal(res.receipt.transportKind, "direct");
  assert.equal(res.receipt.sha256, sha256(payload));
  assert.equal(res.receipt.bytesTransferred, payload.length);
  // Zero IP/secret leakage in serialized receipt.
  assert.doesNotMatch(JSON.stringify(res), /127\.0\.0\.1|transferSecret/);

  const received = await readFile(join(peerProj, "out", "build.bin"));
  assert.equal(sha256(received), sha256(payload));
  assert.equal(macA.archivedWorkspaces.length, 1);
  assert.equal(macA.killedTerminals.length, 1);
  assert.ok(events.some(e => e.type === "snapshot"));
  assert.ok(events.some(e => e.type === "update" && e.receipt.state === "completed"));

  // FT-6: Idempotent reuse returns same receipt; changed params return TRANSFER_CONFLICT.
  const reused = await h.service.start({
    source: { scope: "project", serverId: "srv_self", project: "demo", relativePath: "dist/build.bin" },
    destination: { scope: "project", serverId: "srv_mac_a", project: "demo", relativePath: "out/build.bin" },
    overwrite: false,
    idempotencyKey: "ft1-direct-push",
    waitForCompletion: true,
    waitTimeoutMs: 10_000,
  }, h.paseo);
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.receipt.transferId, res.receipt.transferId);

  const conflict = await h.service.start({
    source: { scope: "project", serverId: "srv_self", project: "demo", relativePath: "dist/build.bin" },
    destination: { scope: "project", serverId: "srv_mac_a", project: "demo", relativePath: "out/build.bin" },
    overwrite: true,
    idempotencyKey: "ft1-direct-push",
    waitForCompletion: true,
    waitTimeoutMs: 10_000,
  }, h.paseo);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, "TRANSFER_CONFLICT");
});

test("FT-2: unreachable direct candidate automatically falls back to E2EE Relay v2", async t => {
  const relayUrl = await startMockRelayV2(t);
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-fb-self-"));
  const peerHome = await mkdtemp(join(tmpdir(), "xfer-fb-peer-"));
  t.after(() => Promise.all([selfHome, peerHome].map(d => rm(d, { recursive: true, force: true }))));

  const payload = randomBytes(350_000);
  const selfInbox = join(selfHome, "plugins", "agentmesh-v2", "inbox");
  await mkdir(selfInbox, { recursive: true });
  await writeFile(join(selfInbox, "pkg.dmg"), payload);

  const macA = makeMockRemoteHost({ serverId: "srv_mac_a", paseoHome: peerHome });
  const h = makeHarness(t, {
    selfHome,
    remotes: { srv_mac_a: macA },
    options: {
      // Closed loopback port simulates EHOSTUNREACH / DIRECT_UNREACHABLE cleanly.
      directCandidatesOverride: () => [{ ip: "127.0.0.1", port: 1, kind: "direct" }],
      relayUrlOverride: relayUrl,
    },
  });

  const res = await h.service.start({
    source: { scope: "inbox", serverId: "srv_self", relativePath: "pkg.dmg" },
    destination: { scope: "inbox", serverId: "srv_mac_a", relativePath: "drop/pkg.dmg" },
    overwrite: false,
    idempotencyKey: "ft2-fallback",
    waitForCompletion: true,
    waitTimeoutMs: 30_000,
  }, h.paseo);

  assert.equal(res.ok, true);
  assert.equal(res.receipt.transportKind, "relay");
  assert.equal(res.receipt.fallbackReason, "DIRECT_UNREACHABLE");
  const received = await readFile(join(peerHome, "plugins", "agentmesh-v2", "inbox", "drop", "pkg.dmg"));
  assert.equal(sha256(received), sha256(payload));
});

test("FT-3: pull remote -> self inbox enforces DEST_EXISTS and supports overwrite: true", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-pull-self-"));
  const peerHome = await mkdtemp(join(tmpdir(), "xfer-pull-peer-"));
  t.after(() => Promise.all([selfHome, peerHome].map(d => rm(d, { recursive: true, force: true }))));

  const peerInbox = join(peerHome, "plugins", "agentmesh-v2", "inbox");
  await mkdir(peerInbox, { recursive: true });
  const v1 = Buffer.from("version-1-artifact");
  const v2 = Buffer.from("version-2-artifact-updated");
  await writeFile(join(peerInbox, "note.txt"), v1);

  const macA = makeMockRemoteHost({ serverId: "srv_mac_a", paseoHome: peerHome });
  const h = makeHarness(t, {
    selfHome,
    remotes: { srv_mac_a: macA },
    options: { directCandidatesOverride: port => [{ ip: "127.0.0.1", port, kind: "direct" }] },
  });

  const first = await h.service.start({
    source: { scope: "inbox", serverId: "srv_mac_a", relativePath: "note.txt" },
    destination: { scope: "inbox", serverId: "srv_self", relativePath: "note.txt" },
    overwrite: false,
    idempotencyKey: "ft3-pull-1",
    waitForCompletion: true,
    waitTimeoutMs: 20_000,
  }, h.paseo);
  assert.equal(first.ok, true);
  assert.equal(await readFile(join(selfHome, "plugins", "agentmesh-v2", "inbox", "note.txt"), "utf8"), v1.toString());

  await writeFile(join(peerInbox, "note.txt"), v2);
  const blocked = await h.service.start({
    source: { scope: "inbox", serverId: "srv_mac_a", relativePath: "note.txt" },
    destination: { scope: "inbox", serverId: "srv_self", relativePath: "note.txt" },
    overwrite: false,
    idempotencyKey: "ft3-pull-2",
    waitForCompletion: true,
    waitTimeoutMs: 20_000,
  }, h.paseo);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, "DEST_EXISTS");

  const replaced = await h.service.start({
    source: { scope: "inbox", serverId: "srv_mac_a", relativePath: "note.txt" },
    destination: { scope: "inbox", serverId: "srv_self", relativePath: "note.txt" },
    overwrite: true,
    idempotencyKey: "ft3-pull-3",
    waitForCompletion: true,
    waitTimeoutMs: 20_000,
  }, h.paseo);
  assert.equal(replaced.ok, true);
  assert.equal(await readFile(join(selfHome, "plugins", "agentmesh-v2", "inbox", "note.txt"), "utf8"), v2.toString());
});

test("FT-4: peer-to-peer remoteA -> remoteB transfers over E2EE Relay without coordinator disk copy", async t => {
  const relayUrl = await startMockRelayV2(t);
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-p2p-self-"));
  const homeA = await mkdtemp(join(tmpdir(), "xfer-p2p-a-"));
  const homeB = await mkdtemp(join(tmpdir(), "xfer-p2p-b-"));
  t.after(() => Promise.all([selfHome, homeA, homeB].map(d => rm(d, { recursive: true, force: true }))));

  const payload = randomBytes(512_000);
  await mkdir(join(homeA, "plugins", "agentmesh-v2", "inbox"), { recursive: true });
  await writeFile(join(homeA, "plugins", "agentmesh-v2", "inbox", "p2p.tar"), payload);

  const remoteA = makeMockRemoteHost({ serverId: "srv_a", paseoHome: homeA });
  const remoteB = makeMockRemoteHost({ serverId: "srv_b", paseoHome: homeB });
  const h = makeHarness(t, {
    selfHome,
    remotes: { srv_a: remoteA, srv_b: remoteB },
    options: { relayUrlOverride: relayUrl },
  });

  const res = await h.service.start({
    source: { scope: "inbox", serverId: "srv_a", relativePath: "p2p.tar" },
    destination: { scope: "inbox", serverId: "srv_b", relativePath: "p2p.tar" },
    overwrite: false,
    idempotencyKey: "ft4-p2p",
    waitForCompletion: true,
    waitTimeoutMs: 30_000,
  }, h.paseo);

  assert.equal(res.ok, true);
  assert.equal(res.receipt.mode, "peer_to_peer");
  assert.equal(res.receipt.transportKind, "relay");
  assert.equal(res.receipt.fallbackReason, "PEER_TO_PEER_RELAY_ONLY");
  const got = await readFile(join(homeB, "plugins", "agentmesh-v2", "inbox", "p2p.tar"));
  assert.equal(sha256(got), sha256(payload));
});

test("FT-5: guardrails fail closed on blocked project, identity mismatch, symlink escape, and config validation", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-sec-self-"));
  const peerHome = await mkdtemp(join(tmpdir(), "xfer-sec-peer-"));
  const outsideDir = await mkdtemp(join(tmpdir(), "xfer-sec-out-"));
  const selfProj = await mkdtemp(join(tmpdir(), "xfer-sec-proj-"));
  t.after(() => Promise.all([selfHome, peerHome, outsideDir, selfProj].map(d => rm(d, { recursive: true, force: true }))));

  await writeFile(join(outsideDir, "secret.txt"), "top-secret");
  await symlink(join(outsideDir, "secret.txt"), join(selfProj, "escape.txt"));

  const spoofed = {
    api: {
      hosts: { list: async () => ({ self: { serverId: "srv_wrong", label: "Wrong" }, hosts: [] }) },
      projects: { list: async () => ({ projects: [] }) },
      dispose: async () => {},
    },
  };
  const cleanPeer = makeMockRemoteHost({ serverId: "srv_peer", paseoHome: peerHome });
  const h = makeHarness(t, {
    selfHome,
    remotes: { srv_peer: cleanPeer, srv_spoof: spoofed },
    projectsSelf: [{ projectId: "prj_1", projectDisplayName: "demo", projectRootPath: selfProj, projectKind: "git" }],
    blocksList: [{ serverId: "srv_self", project: "demo", blockedAt: 1 }],
  });

  const blocked = await h.service.start({
    source: { scope: "project", serverId: "srv_self", project: "demo", relativePath: "a.txt" },
    destination: { scope: "inbox", serverId: "srv_peer", relativePath: "a.txt" },
    overwrite: false,
    waitForCompletion: true,
    waitTimeoutMs: 5_000,
  }, h.paseo);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, "PROJECT_BLOCKED");

  const mismatch = await h.service.start({
    source: { scope: "inbox", serverId: "srv_self", relativePath: "a.txt" },
    destination: { scope: "inbox", serverId: "srv_spoof", relativePath: "a.txt" },
    overwrite: false,
    waitForCompletion: true,
    waitTimeoutMs: 5_000,
  }, h.paseo);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errorCode, "NODE_IDENTITY_MISMATCH");

  const h2 = makeHarness(t, {
    selfHome,
    remotes: { srv_peer: cleanPeer },
    projectsSelf: [{ projectId: "prj_1", projectDisplayName: "demo", projectRootPath: selfProj, projectKind: "git" }],
  });
  const escaped = await h2.service.start({
    source: { scope: "project", serverId: "srv_self", project: "demo", relativePath: "escape.txt" },
    destination: { scope: "inbox", serverId: "srv_peer", relativePath: "x.txt" },
    overwrite: false,
    waitForCompletion: true,
    waitTimeoutMs: 5_000,
  }, h2.paseo);
  assert.equal(escaped.ok, false);
  assert.equal(escaped.errorCode, "TRANSFER_PATH_INVALID");

  const badCfg = await h2.rpc("mesh.transfer-config", {
    action: "set",
    patch: { relayUrl: "http://insecure.example.com/ws" },
  });
  assert.equal(badCfg.ok, false);
  assert.equal(badCfg.errorCode, "TRANSFER_CONFIG_INVALID");
});

test("index.server.ts registers transfer MCP tools and agent.open.before guidance", async t => {
  const srv = await serverHost(t, null, {
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "srv_local", label: "Local" }, hosts: [] }) },
      projects: { list: async () => ({ projects: [] }) },
    },
  });
  assert.equal(srv.hasRpc("mesh.transfer-file"), true);
  assert.equal(srv.hasRpc("mesh.transfer-status"), true);
  assert.equal(srv.hasRpc("mesh.transfers"), true);
  assert.equal(srv.hasRpc("mesh.transfer-cancel"), true);
  assert.equal(srv.hasRpc("mesh.transfer-config"), true);
  assert.equal(srv.hasRpc("mesh.transfer-tunnel-setup"), true);
  assert.equal(srv.hasRpc("mesh.transfer-test-tunnel"), true);
  assert.equal(srv.hasRpc("mesh.transfer-live"), true);

  const launch = await srv.open();
  const toolNames = launch.tools.map(tool => tool.name);
  assert.ok(toolNames.includes("mesh_transfer_file"));
  assert.ok(toolNames.includes("mesh_transfer_status"));
  assert.ok(toolNames.includes("mesh_transfer_cancel"));
  assert.match((launch.appendSystemPrompt ?? []).join(" "), /mesh_transfer_file/);
});

test("FT-7: MeshScreen renders Transfers drawer, Transport & Tunnel panel, and TransferFileModal cleanly", async t => {
  const setupCalls = [];
  const defaultCfg = {
    transportMode: "auto",
    relayUrl: "wss://relay.paseo.sh/ws",
    directTimeoutMs: 1500,
    maxFileBytes: 2_147_483_648,
    chunkSize: 262_144,
    tunnelEnabled: true,
    tunnelProtocol: "http2",
    tunnelStartupTimeoutMs: 20_000,
    tunnelManaged: false,
  };
  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.paseo-nodes") {
      return {
        observedAt: Date.now(),
        total: 1,
        self: { serverId: "srv_self", name: "SelfMac", status: "online", enabled: true, linkKind: "self", capabilities: { providers: [], projectCount: 0, projects: [], observedAt: Date.now() } },
        nodes: [
          { serverId: "srv_self", name: "SelfMac", status: "online", enabled: true, linkKind: "self", capabilities: { providers: [], projectCount: 0, projects: [], observedAt: Date.now() } },
          { serverId: "srv_peer", name: "MacA", status: "online", enabled: true, linkKind: "daemon-linked", routeKind: "relay", capabilities: { providers: [], projectCount: 0, projects: [], observedAt: Date.now() } },
        ],
        observations: [{ sourceServerId: "srv_self", observedVia: "daemon", links: [{ targetServerId: "srv_peer", label: "MacA", status: "online", enabled: true, routeKind: "relay" }] }],
        edges: [{ from: "srv_self", to: "srv_peer", status: "online", routeKind: "relay", observedVia: "daemon" }],
        topology: {
          verdict: "two-node-link",
          vertices: ["srv_self", "srv_peer"],
          fullMesh: false,
          survivesAnySingleLoss: false,
          singlePointsOfFailure: [],
          missingLinks: [{ from: "srv_peer", to: "srv_self" }],
          asymmetricLinks: [],
          inactiveLinks: [],
          unverifiedSources: ["srv_peer"],
          appOnlyNodes: [],
          relayEdgeCount: 1,
        },
      };
    }
    if (name === "mesh.routing-policy") {
      return { ok: true, trustBoundary: "coordinator-local-policy", policy: { version: 2, defaults: { coordinatorMaxConcurrent: 2, workerMaxConcurrent: 3, preferOffload: true }, hostsByServerId: {}, projectAffinity: {} } };
    }
    if (name === "mesh.repos") {
      return { trustBoundary: "host-level-guardrail", mode: "default-allow-denylist", projects: [], blocked: [] };
    }
    if (name === "mesh.transfer-tunnel-setup") {
      setupCalls.push(input);
      return {
        ok: true,
        status: {
          binarySource: "system",
          binaryVersion: "2026.12.0",
          canInstallBinary: true,
          managedAuthStatus: "idle",
          managedCertPresent: false,
          managedCredentialsPresent: false,
          externalCloudflaredDetected: false,
          effectiveMode: "quick",
          config: defaultCfg,
        },
      };
    }
    if (name === "mesh.transfer-config") {
      return { ok: true, config: defaultCfg };
    }
    return {};
  });

  const screen = host.screens.get("mesh");
  assert.ok(screen);
  const view = await host.render(screen.Component, props(false));
  await expectText(t, view, /Transfers/);
  await press(view, "Toggle mesh transfers");
  await expectText(t, view, /Mesh Transfers/);
  await press(view, "Toggle transport settings");
  await expectText(t, view, /TRANSPORT & RELAY POLICY/);
  assert.ok(setupCalls.some(c => c.action === "status"));
  await press(view, "New transfer");
  await expectText(t, view, /Transfer file/);
  assert.match(visible(view), /Overwrite existing file/);
});

test("FT-8a: unreachable direct falls back lazily to embedded RFC 6455 tunnel for >1 MiB push and pull with zero leakage", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-tun-self-"));
  const peerHome = await mkdtemp(join(tmpdir(), "xfer-tun-peer-"));
  t.after(() => Promise.all([selfHome, peerHome].map(d => rm(d, { recursive: true, force: true }))));

  const payload = randomBytes(1_150_000);
  const selfInbox = join(selfHome, "plugins", "agentmesh-v2", "inbox");
  await mkdir(selfInbox, { recursive: true });
  await writeFile(join(selfInbox, "big.bin"), payload);

  let closeCount = 0;
  let capturedToken = "";
  const macA = makeMockRemoteHost({ serverId: "srv_mac_a", paseoHome: peerHome });
  const h = makeHarness(t, {
    selfHome,
    remotes: { srv_mac_a: macA },
    options: {
      directCandidatesOverride: () => [{ ip: "127.0.0.1", port: 1, kind: "direct" }],
      tunnelLauncherOverride: async ({ localPort, healthToken }) => {
        const health = await fetch(`http://127.0.0.1:${localPort}/healthz`);
        assert.equal(health.status, 200);
        assert.equal(await health.text(), `ok:${healthToken}`);
        capturedToken = healthToken;
        return {
          baseWsUrl: `ws://127.0.0.1:${localPort}/ws`,
          close: () => { closeCount++; },
        };
      },
    },
  });

  const events = [];
  const unsub = await h.subscribe("mesh.transfer-live", ev => events.push(ev));
  t.after(() => unsub());

  const pushed = await h.service.start({
    source: { scope: "inbox", serverId: "srv_self", relativePath: "big.bin" },
    destination: { scope: "inbox", serverId: "srv_mac_a", relativePath: "recv/big.bin" },
    overwrite: false,
    idempotencyKey: "ft8a-push",
    waitForCompletion: true,
    waitTimeoutMs: 30_000,
  }, h.paseo);

  assert.equal(pushed.ok, true);
  assert.equal(pushed.receipt.transportKind, "tunnel");
  assert.equal(pushed.receipt.fallbackReason, "DIRECT_UNREACHABLE");
  assert.equal(pushed.receipt.sha256, sha256(payload));
  assert.equal(closeCount >= 1, true);

  const wireDump = JSON.stringify({ pushed, events });
  assert.doesNotMatch(wireDump, /127\.0\.0\.1|trycloudflare|transferSecret|token=/i);
  if (capturedToken) assert.equal(wireDump.includes(capturedToken), false);

  const peerFile = await readFile(join(peerHome, "plugins", "agentmesh-v2", "inbox", "recv", "big.bin"));
  assert.equal(sha256(peerFile), sha256(payload));

  const pulled = await h.service.start({
    source: { scope: "inbox", serverId: "srv_mac_a", relativePath: "recv/big.bin" },
    destination: { scope: "inbox", serverId: "srv_self", relativePath: "pulled/big.bin" },
    overwrite: false,
    idempotencyKey: "ft8a-pull",
    waitForCompletion: true,
    waitTimeoutMs: 30_000,
  }, h.paseo);

  assert.equal(pulled.ok, true);
  assert.equal(pulled.receipt.transportKind, "tunnel");
  assert.equal(pulled.receipt.fallbackReason, "DIRECT_UNREACHABLE");
  assert.equal(sha256(await readFile(join(selfInbox, "pulled", "big.bin"))), sha256(payload));
  assert.equal(closeCount >= 2, true);
});

test("FT-8b: embedded RFC 6455 WS server reassembles fragmented frames, answers Ping, rejects 403, and drops >2 MiB", async t => {
  const { createLocalTransferWsServer } = loadTunnelModule();
  const received = [];
  let closedCount = 0;
  const srv = await createLocalTransferWsServer({
    mode: "direct",
    onDirectConnection(conn) {
      conn.onFrame = buf => received.push(buf);
      conn.onClose = () => { closedCount++; };
    },
  });
  t.after(() => srv.close());

  // Bad token -> 403
  const badStatus = await new Promise((resolve, reject) => {
    const s = connect(srv.port, "127.0.0.1", () => {
      s.write(
        "GET /ws?token=wrong HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let head = "";
    s.on("data", chunk => {
      head += chunk.toString("utf8");
      if (head.includes("\r\n")) {
        s.destroy();
        resolve(head.split("\r\n")[0]);
      }
    });
    s.on("error", reject);
  });
  assert.match(badStatus, /403 Forbidden/);

  // Valid token -> fragmented binary message with interleaved Ping
  const part1 = Buffer.from("hello-fragment-");
  const part2 = randomBytes(128);
  const pingPayload = Buffer.from("ping-123");
  const pongByte = await new Promise((resolve, reject) => {
    const s = connect(srv.port, "127.0.0.1", () => {
      s.write(
        `GET /ws?token=${srv.pathToken} HTTP/1.1\r\n` +
        "Host: 127.0.0.1\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let upgraded = false;
    let buf = Buffer.alloc(0);
    s.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx >= 0) {
          upgraded = true;
          buf = buf.subarray(idx + 4);
          s.write(Buffer.concat([
            makeMaskedWsFrame(part1, 0x02, false),
            makeMaskedWsFrame(pingPayload, 0x09, true),
            makeMaskedWsFrame(part2, 0x00, true),
          ]));
        }
      }
      if (upgraded && buf.length >= 2 + pingPayload.length) {
        const op = buf[0] & 0x0f;
        const len = buf[1] & 0x7f;
        if (buf.length >= 2 + len) {
          const pong = Buffer.from(buf.subarray(2, 2 + len));
          s.destroy();
          resolve({ op, pong });
        }
      }
    });
    s.on("error", reject);
  });
  assert.equal(pongByte.op, 0x0a);
  assert.deepEqual(pongByte.pong, pingPayload);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], Buffer.concat([part1, part2]));

  // Oversized frame header (> 2 MiB) -> connection dropped
  const dropped = await new Promise(resolve => {
    const s = connect(srv.port, "127.0.0.1", () => {
      s.write(
        `GET /ws?token=${srv.pathToken} HTTP/1.1\r\n` +
        "Host: 127.0.0.1\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let upgraded = false;
    let buf = Buffer.alloc(0);
    s.on("data", chunk => {
      if (!upgraded) {
        buf = Buffer.concat([buf, chunk]);
        if (buf.indexOf("\r\n\r\n") >= 0) {
          upgraded = true;
          const badHdr = Buffer.alloc(14);
          badHdr[0] = 0x82;
          badHdr[1] = 0x80 | 127;
          badHdr.writeBigUInt64BE(BigInt(3 * 1024 * 1024), 2);
          s.write(badHdr);
        }
      }
    });
    s.on("close", () => resolve(true));
    s.on("error", () => resolve(true));
  });
  assert.equal(dropped, true);
  assert.equal(closedCount >= 1, true);
});

test("FT-8c: tunnel-only policy, TUNNEL_UNAVAILABLE fail-closed, and auto fallback to Relay", async t => {
  const relayUrl = await startMockRelayV2(t);
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-to-self-"));
  const peerHome = await mkdtemp(join(tmpdir(), "xfer-to-peer-"));
  t.after(() => Promise.all([selfHome, peerHome].map(d => rm(d, { recursive: true, force: true }))));

  const payload = randomBytes(120_000);
  const selfInbox = join(selfHome, "plugins", "agentmesh-v2", "inbox");
  await mkdir(selfInbox, { recursive: true });
  await writeFile(join(selfInbox, "sample.bin"), payload);
  const macA = makeMockRemoteHost({ serverId: "srv_mac_a", paseoHome: peerHome });

  // 1) tunnel-only succeeds over tunnel
  const hOk = makeHarness(t, {
    selfHome,
    remotes: { srv_mac_a: macA },
    options: {
      tunnelLauncherOverride: async ({ localPort }) => ({
        baseWsUrl: `ws://127.0.0.1:${localPort}/ws`,
        close: () => {},
      }),
    },
  });
  const tunOk = await hOk.service.start({
    source: { scope: "inbox", serverId: "srv_self", relativePath: "sample.bin" },
    destination: { scope: "inbox", serverId: "srv_mac_a", relativePath: "t1/sample.bin" },
    overwrite: false,
    transportMode: "tunnel-only",
    idempotencyKey: "ft8c-tunnel-ok",
    waitForCompletion: true,
    waitTimeoutMs: 20_000,
  }, hOk.paseo);
  assert.equal(tunOk.ok, true);
  assert.equal(tunOk.receipt.transportKind, "tunnel");
  assert.equal(tunOk.receipt.fallbackReason, "POLICY_TUNNEL_ONLY");

  // 2) tunnel-only fails closed when tunnel unavailable
  const hFail = makeHarness(t, {
    selfHome,
    remotes: { srv_mac_a: macA },
    options: {
      relayUrlOverride: relayUrl,
      tunnelLauncherOverride: async () => {
        throw new Error("Cloudflare quick tunnel rate-limited (429).");
      },
    },
  });
  const tunFail = await hFail.service.start({
    source: { scope: "inbox", serverId: "srv_self", relativePath: "sample.bin" },
    destination: { scope: "inbox", serverId: "srv_mac_a", relativePath: "t2/sample.bin" },
    overwrite: false,
    transportMode: "tunnel-only",
    idempotencyKey: "ft8c-tunnel-fail",
    waitForCompletion: true,
    waitTimeoutMs: 20_000,
  }, hFail.paseo);
  assert.equal(tunFail.ok, false);
  assert.equal(tunFail.errorCode, "TRANSFER_TRANSPORT_FAILED");
  assert.equal(tunFail.receipt?.fallbackReason, "TUNNEL_UNAVAILABLE");

  // 3) auto falls back from unreachable direct + failed tunnel -> Relay
  const hAuto = makeHarness(t, {
    selfHome,
    remotes: { srv_mac_a: macA },
    options: {
      directCandidatesOverride: () => [{ ip: "127.0.0.1", port: 1, kind: "direct" }],
      relayUrlOverride: relayUrl,
      tunnelLauncherOverride: async () => {
        throw new Error("simulated 429");
      },
    },
  });
  const autoFb = await hAuto.service.start({
    source: { scope: "inbox", serverId: "srv_self", relativePath: "sample.bin" },
    destination: { scope: "inbox", serverId: "srv_mac_a", relativePath: "t3/sample.bin" },
    overwrite: false,
    transportMode: "auto",
    idempotencyKey: "ft8c-auto-relay",
    waitForCompletion: true,
    waitTimeoutMs: 30_000,
  }, hAuto.paseo);
  assert.equal(autoFb.ok, true);
  assert.equal(autoFb.receipt.transportKind, "relay");
  assert.equal(sha256(await readFile(join(peerHome, "plugins", "agentmesh-v2", "inbox", "t3", "sample.bin"))), sha256(payload));
});

test("FT-8d: peer-to-peer remoteA -> remoteB runs over coordinator in-memory tunnel room with zero coordinator disk copy", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-p2pt-self-"));
  const homeA = await mkdtemp(join(tmpdir(), "xfer-p2pt-a-"));
  const homeB = await mkdtemp(join(tmpdir(), "xfer-p2pt-b-"));
  t.after(() => Promise.all([selfHome, homeA, homeB].map(d => rm(d, { recursive: true, force: true }))));

  const payload = randomBytes(420_000);
  await mkdir(join(homeA, "plugins", "agentmesh-v2", "inbox"), { recursive: true });
  await writeFile(join(homeA, "plugins", "agentmesh-v2", "inbox", "room.tar"), payload);

  let closeCalled = false;
  const remoteA = makeMockRemoteHost({ serverId: "srv_a", paseoHome: homeA });
  const remoteB = makeMockRemoteHost({ serverId: "srv_b", paseoHome: homeB });
  const h = makeHarness(t, {
    selfHome,
    remotes: { srv_a: remoteA, srv_b: remoteB },
    options: {
      tunnelLauncherOverride: async ({ localPort }) => ({
        baseWsUrl: `ws://127.0.0.1:${localPort}/ws`,
        close: () => { closeCalled = true; },
      }),
    },
  });

  const res = await h.service.start({
    source: { scope: "inbox", serverId: "srv_a", relativePath: "room.tar" },
    destination: { scope: "inbox", serverId: "srv_b", relativePath: "room.tar" },
    overwrite: false,
    idempotencyKey: "ft8d-p2p-tunnel",
    waitForCompletion: true,
    waitTimeoutMs: 30_000,
  }, h.paseo);

  assert.equal(res.ok, true);
  assert.equal(res.receipt.mode, "peer_to_peer");
  assert.equal(res.receipt.transportKind, "tunnel");
  assert.equal(res.receipt.fallbackReason, "PEER_TO_PEER_TUNNEL");
  assert.equal(closeCalled, true);
  assert.equal(existsSync(join(selfHome, "plugins", "agentmesh-v2", "inbox", "room.tar")), false);
  assert.equal(sha256(await readFile(join(homeB, "plugins", "agentmesh-v2", "inbox", "room.tar"))), sha256(payload));
});

test("FT-8e: mesh.transfer-config validates named tunnel pairs and supports clearing back to Quick Tunnel", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-cfg-self-"));
  t.after(() => rm(selfHome, { recursive: true, force: true }));
  const h = makeHarness(t, { selfHome, remotes: {} });

  const half = await h.rpc("mesh.transfer-config", {
    action: "set",
    patch: { tunnelName: "mesh-xfer" },
  });
  assert.equal(half.ok, false);
  assert.equal(half.errorCode, "TRANSFER_CONFIG_INVALID");

  const saved = await h.rpc("mesh.transfer-config", {
    action: "set",
    patch: {
      transportMode: "tunnel-only",
      tunnelProtocol: "auto",
      tunnelName: "mesh-xfer",
      tunnelHostname: "Xfer.Example.COM",
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.config.transportMode, "tunnel-only");
  assert.equal(saved.config.tunnelProtocol, "auto");
  assert.equal(saved.config.tunnelName, "mesh-xfer");
  assert.equal(saved.config.tunnelHostname, "xfer.example.com");

  const cleared = await h.rpc("mesh.transfer-config", {
    action: "set",
    patch: { tunnelName: null, tunnelHostname: null },
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.config.tunnelName, undefined);
  assert.equal(cleared.config.tunnelHostname, undefined);
});

test("FT-9a: isolated cloudflared setup RPCs manage binary install/remove, browser auth, one-click provision, and disconnect", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-setup-self-"));
  t.after(() => rm(selfHome, { recursive: true, force: true }));

  let binaryState = { source: "none" };
  let certPresent = false;
  let credsPresent = false;
  let authState = { status: "idle" };
  const fakeUuid = "12345678-1234-4234-8234-1234567890ab";

  const h = makeHarness(t, {
    selfHome,
    remotes: {},
    options: {
      setupOverrides: {
        inspectBinary: async () => binaryState,
        installBinary: async () => {
          binaryState = { source: "plugin", path: "/managed/cloudflared", version: "2026.12.0" };
          return binaryState;
        },
        removeBinary: async () => {
          binaryState = { source: "none" };
        },
        hasExternalCert: () => true,
        hasManagedCert: () => certPresent,
        hasManagedCredentials: id => credsPresent && id === fakeUuid,
        getAuthState: () => (certPresent ? { status: "authorized" } : authState),
        startAuth: async () => {
          authState = { status: "pending", authUrl: "https://dash.cloudflare.com/argotunnel?aud=&callback=abc" };
          return authState;
        },
        cancelAuth: () => {
          authState = { status: "cancelled" };
          return authState;
        },
        provisionManagedTunnel: async ({ tunnelHostname, tunnelName }) => {
          credsPresent = true;
          return { tunnelId: fakeUuid, tunnelName, tunnelHostname };
        },
        disconnectManagedAuth: async () => {
          certPresent = false;
          credsPresent = false;
          authState = { status: "idle" };
        },
      },
    },
  });

  const st0 = await h.rpc("mesh.transfer-tunnel-setup", { action: "status" });
  assert.equal(st0.ok, true);
  assert.equal(st0.status.binarySource, "none");
  assert.equal(st0.status.externalCloudflaredDetected, true);
  assert.equal(st0.status.effectiveMode, "quick");

  const inst = await h.rpc("mesh.transfer-tunnel-setup", { action: "install-binary" });
  assert.equal(inst.ok, true);
  assert.equal(inst.status.binarySource, "plugin");
  assert.equal(inst.status.binaryVersion, "2026.12.0");

  const auth = await h.rpc("mesh.transfer-tunnel-setup", { action: "start-auth" });
  assert.equal(auth.ok, true);
  assert.equal(auth.status.managedAuthStatus, "pending");
  assert.match(auth.status.authUrl, /^https:\/\/dash\.cloudflare\.com\//);

  const cancelled = await h.rpc("mesh.transfer-tunnel-setup", { action: "cancel-auth" });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.status.managedAuthStatus, "cancelled");

  certPresent = true;
  const prov = await h.rpc("mesh.transfer-tunnel-setup", {
    action: "provision",
    tunnelHostname: "XFER.Example.COM",
    tunnelName: "agentmesh-xfer",
    overwriteDns: false,
  });
  assert.equal(prov.ok, true);
  assert.equal(prov.status.effectiveMode, "managed-named");
  assert.equal(prov.status.managedCredentialsPresent, true);
  assert.equal(prov.status.config.tunnelManaged, true);
  assert.equal(prov.status.config.tunnelId, fakeUuid);
  assert.equal(prov.status.config.tunnelHostname, "xfer.example.com");

  const rawCfg = await readFile(join(selfHome, "plugins", "agentmesh-v2", "transfer-config.json"), "utf8");
  assert.doesNotMatch(rawCfg, /cf-home|credentials|\.pem|cert/i);

  const disc = await h.rpc("mesh.transfer-tunnel-setup", { action: "disconnect" });
  assert.equal(disc.ok, true);
  assert.equal(disc.status.effectiveMode, "quick");
  assert.equal(disc.status.config.tunnelManaged, false);
  assert.equal(disc.status.config.tunnelId, undefined);
  assert.equal(disc.status.config.tunnelHostname, undefined);

  const rem = await h.rpc("mesh.transfer-tunnel-setup", { action: "remove-binary" });
  assert.equal(rem.ok, true);
  assert.equal(rem.status.binarySource, "none");
});

test("FT-9b: mesh.transfer-test-tunnel probes /healthz cleanly without leaking URLs or tokens and sanitizes 429 failures", async t => {
  const selfHome = await mkdtemp(join(tmpdir(), "xfer-probe-self-"));
  t.after(() => rm(selfHome, { recursive: true, force: true }));

  const hOk = makeHarness(t, {
    selfHome,
    remotes: {},
    options: {
      tunnelLauncherOverride: async ({ localPort, healthToken }) => {
        const res = await fetch(`http://127.0.0.1:${localPort}/healthz`);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), `ok:${healthToken}`);
        return { baseWsUrl: `ws://127.0.0.1:${localPort}/ws`, close: () => {} };
      },
    },
  });
  const ok = await hOk.rpc("mesh.transfer-test-tunnel", {});
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, "quick");
  assert.equal(ok.protocol, "http2");
  assert.doesNotMatch(JSON.stringify(ok), /127\.0\.0\.1|trycloudflare|token/i);

  const hFail = makeHarness(t, {
    selfHome,
    remotes: {},
    options: {
      tunnelLauncherOverride: async () => {
        throw new Error("Cloudflare quick tunnel rate-limited (429) at https://secret-slug.trycloudflare.com");
      },
    },
  });
  const failed = await hFail.rpc("mesh.transfer-test-tunnel", {});
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, "TUNNEL_UNAVAILABLE");
  assert.doesNotMatch(failed.summary, /trycloudflare|secret-slug/i);
  assert.match(failed.summary, /429/);
});

test("FT-9c: AgentMeshSettingsScreen handles auth flow, managed tunnel provisioning, and Test tunnel in UI", async t => {
  let certPresent = false;
  let authStatus = "idle";
  let authUrl;
  let effectiveMode = "quick";
  const cfg = {
    transportMode: "auto",
    relayUrl: "wss://relay.paseo.sh/ws",
    directTimeoutMs: 1500,
    maxFileBytes: 2_147_483_648,
    chunkSize: 262_144,
    tunnelEnabled: true,
    tunnelProtocol: "http2",
    tunnelStartupTimeoutMs: 20_000,
    tunnelManaged: false,
  };
  const makeStatus = () => ({
    binarySource: "system",
    binaryVersion: "2026.12.0",
    canInstallBinary: true,
    managedAuthStatus: authStatus,
    managedCertPresent: certPresent,
    managedCredentialsPresent: effectiveMode === "managed-named",
    externalCloudflaredDetected: true,
    ...(authStatus === "pending" && authUrl ? { authUrl } : {}),
    effectiveMode,
    config: { ...cfg },
  });

  const host = clientHost(t, async (name, input) => {
    if (name === "mesh.transfer-tunnel-setup") {
      if (input.action === "start-auth") {
        authStatus = "pending";
        authUrl = "https://dash.cloudflare.com/argotunnel?callback=test";
        return { ok: true, status: makeStatus(), message: "Open the authorization link in your browser." };
      }
      if (input.action === "provision") {
        effectiveMode = "managed-named";
        cfg.tunnelManaged = true;
        cfg.tunnelId = "12345678-1234-4234-8234-1234567890ab";
        cfg.tunnelName = input.tunnelName;
        cfg.tunnelHostname = input.tunnelHostname.toLowerCase();
        return { ok: true, status: makeStatus(), message: "Managed named tunnel created and bound." };
      }
      return { ok: true, status: makeStatus() };
    }
    if (name === "mesh.transfer-test-tunnel") {
      return {
        ok: true,
        mode: effectiveMode,
        protocol: "http2",
        elapsedMs: 42,
        summary: "Tunnel reachable end-to-end via /healthz.",
      };
    }
    return {};
  });

  const settings = host.settingsScreens.get("transport");
  assert.ok(settings);
  const view = await host.render(settings.Component, props(false));
  await expectText(t, view, /Ready \(system · v2026\.12\.0\)/);
  await press(view, "Authorize Cloudflare");
  await expectText(t, view, /Copy auth link/);

  // Simulate browser authorization completing -> re-render
  certPresent = true;
  authStatus = "authorized";
  authUrl = undefined;
  await host.render(settings.Component, props(true));
  // Trigger status refresh through a fresh mount after authorization
  const view2 = await host.render(settings.Component, props(false));
  assert.ok(view2);

  // Also test fresh mount when already authorized -> provision + Test tunnel
  const host2 = clientHost(t, async (name, input) => {
    if (name === "mesh.transfer-tunnel-setup") {
      if (input.action === "provision") {
        effectiveMode = "managed-named";
        cfg.tunnelManaged = true;
        cfg.tunnelId = "12345678-1234-4234-8234-1234567890ab";
        cfg.tunnelName = input.tunnelName;
        cfg.tunnelHostname = input.tunnelHostname.toLowerCase();
        return { ok: true, status: makeStatus(), message: "Managed named tunnel created and bound." };
      }
      return { ok: true, status: makeStatus() };
    }
    if (name === "mesh.transfer-test-tunnel") {
      return { ok: true, mode: effectiveMode, protocol: "http2", elapsedMs: 38, summary: "Tunnel reachable end-to-end via /healthz." };
    }
    return {};
  });
  const viewAuthed = await host2.render(host2.settingsScreens.get("transport").Component, props(false));
  await expectText(t, viewAuthed, /Cloudflare authorized/);
  const subInput = viewAuthed.root.findAllByType("TextInput").find(n => n.props.accessibilityLabel === "Tunnel subdomain");
  assert.ok(subInput);
  const { act } = await import("react");
  await act(async () => { subInput.props.onChangeText("xfer.example.com"); });
  await press(viewAuthed, "Create and bind tunnel");
  await expectText(t, viewAuthed, /Managed named tunnel created and bound/);
  await press(viewAuthed, "Test tunnel");
  await expectText(t, viewAuthed, /38 ms/);
});
