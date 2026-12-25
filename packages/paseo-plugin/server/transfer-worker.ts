// Self-contained Node 22+ ephemeral transfer worker launched via remote.terminals.create.
// Receives JSON config in <=240-byte base64 chunks over stdin (never in process args or disk),
// validates path containment before opening sockets, runs X25519+HMAC+AES-256-GCM streaming
// with sliding-window backpressure and atomic .part rename, and emits a sanitized marker line.

export const WORKER_READY_MARKER = "AGENTMESH_XFER_READY";
export const WORKER_RESULT_PREFIX = "AGENTMESH_XFER_RESULT:";
export const WORKER_NEED_FALLBACK_PREFIX = "AGENTMESH_XFER_NEED_FALLBACK:";
export const WORKER_CFG_PREFIX = "CFG:";
export const WORKER_CFG_END = "CFG_END";
export const WORKER_FB_PREFIX = "FB:";
export const WORKER_FB_END = "FB_END:";

const WORKER_SCRIPT = String.raw`
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const READY = "AGENTMESH_XFER_READY";
const RES_PREFIX = "AGENTMESH_XFER_RESULT:";
const MAX_FRAME = 2 * 1024 * 1024;
const FT_META = 1, FT_DATA = 2, FT_ACK = 3, FT_DONE = 4, FT_VERIFIED = 5, FT_ERROR = 6;
const DIR_S2C = 1, DIR_C2S = 2;
const RESERVED_WIN = new Set(["CON","PRN","AUX","NUL","COM1","COM2","COM3","COM4","COM5","COM6","COM7","COM8","COM9","LPT1","LPT2","LPT3","LPT4","LPT5","LPT6","LPT7","LPT8","LPT9"]);

let exited = false;
let activePart = null;
let activeSocket = null;
let activeWs = null;
let startTimer = null;

function sanitizeErr(raw) {
  const s = typeof raw === "string" ? raw : (raw && raw.message ? String(raw.message) : "");
  return s
    .replace(/(?:wss?|https?|relay):\/\/\S+/gi, "[url]")
    .replace(/\b[a-z0-9-]+\.trycloudflare\.com\b/gi, "[tunnel]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[ip]")
    .replace(/(?:token|secret|password|key)=[^\s&]+/gi, "[redacted]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

function finish(obj, code) {
  if (exited) return;
  exited = true;
  if (startTimer) clearTimeout(startTimer);
  try { if (activeSocket) activeSocket.destroy(); } catch {}
  try { if (activeWs) activeWs.close(); } catch {}
  if (activePart) {
    try { fs.unlinkSync(activePart); } catch {}
    activePart = null;
  }
  try { process.stdout.write(RES_PREFIX + JSON.stringify(obj) + "\n"); } catch {}
  setTimeout(() => process.exit(code), 30);
}

function fail(code, reason, extra) {
  finish(Object.assign({ ok: false, code, reason: sanitizeErr(reason || code) }, extra || {}), 1);
}

process.on("SIGINT", () => fail("TRANSFER_CANCELLED", "Worker interrupted."));
process.on("SIGTERM", () => fail("TRANSFER_CANCELLED", "Worker terminated."));

if (typeof WebSocket !== "function" || typeof crypto.diffieHellman !== "function" || typeof crypto.hkdfSync !== "function") {
  fail("REMOTE_RUNTIME_UNAVAILABLE", "Remote host requires Node.js 22+ with built-in WebSocket and X25519 crypto.");
}

function normRel(raw) {
  if (typeof raw !== "string" || !raw.length || raw.length > 512) return null;
  if (/[\x00-\x1f\x7f]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) return null;
  const n = raw.replace(/\\/g, "/");
  if (n.endsWith("/")) return null;
  const segs = n.split("/");
  if (!segs.length) return null;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (!s || s === "." || s === "..") return null;
    if (i === 0 && s.toLowerCase() === ".git") return null;
    if (RESERVED_WIN.has(s.split(".", 1)[0].toUpperCase())) return null;
    if (s.endsWith(" ") || s.endsWith(".")) return null;
  }
  return segs;
}

function isInside(rootReal, targetPath) {
  if (targetPath === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return targetPath.startsWith(prefix);
}

function proof(secret, label, sessionId, parts) {
  return crypto.createHmac("sha256", secret).update([label, sessionId].concat(parts).join("|"), "utf8").digest("base64");
}

function verifyProof(secret, label, sessionId, providedB64, parts) {
  if (typeof providedB64 !== "string" || !providedB64) return false;
  const exp = Buffer.from(proof(secret, label, sessionId, parts), "base64");
  const got = Buffer.from(providedB64, "base64");
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

function deriveKey(priv, peerPubB64, secret, sessionId) {
  const peerKey = crypto.createPublicKey({ key: Buffer.from(peerPubB64, "base64"), format: "der", type: "spki" });
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: peerKey });
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.concat([shared, secret]), Buffer.from(sessionId, "utf8"), Buffer.from("agentmesh-xfer-v1", "utf8"), 32));
}

function makeNonce(dir, seq) {
  const b = Buffer.allocUnsafe(12);
  b.writeUInt32BE(dir, 0);
  b.writeBigUInt64BE(seq, 4);
  return b;
}

function encFrame(key, sessionId, dir, seq, ft, pt) {
  const c = crypto.createCipheriv("aes-256-gcm", key, makeNonce(dir, seq));
  c.setAAD(Buffer.from(sessionId + "|" + dir + "|" + seq + "|" + ft, "utf8"));
  const body = Buffer.concat([c.update(pt), c.final()]);
  const hdr = Buffer.allocUnsafe(9);
  hdr.writeUInt8(ft, 0);
  hdr.writeBigUInt64BE(seq, 1);
  return Buffer.concat([hdr, c.getAuthTag(), body]);
}

function decFrame(key, sessionId, dir, expectedSeq, raw) {
  if (raw.length < 25) throw new Error("Frame truncated");
  const ft = raw.readUInt8(0);
  const seq = raw.readBigUInt64BE(1);
  if (seq !== expectedSeq) throw new Error("Unexpected frame sequence");
  const d = crypto.createDecipheriv("aes-256-gcm", key, makeNonce(dir, seq));
  d.setAAD(Buffer.from(sessionId + "|" + dir + "|" + seq + "|" + ft, "utf8"));
  d.setAuthTag(raw.subarray(9, 25));
  const pt = Buffer.concat([d.update(raw.subarray(25)), d.final()]);
  return { ft, seq, pt };
}

function wrapTcp(buf) {
  if (buf.length > MAX_FRAME) throw new Error("Frame too large");
  const h = Buffer.allocUnsafe(4);
  h.writeUInt32BE(buf.length, 0);
  return Buffer.concat([h, buf]);
}

function toBuf(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data), "utf8");
}

function preparePath(cfg) {
  const segs = normRel(cfg.relativePath);
  if (!segs) return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Invalid relative path." };
  const root = cfg.scope === "inbox"
    ? path.join(process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), "plugins", "agentmesh-v2", "inbox")
    : cfg.rootPath;
  if (!root || typeof root !== "string") return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Missing root directory." };
  if (cfg.scope === "inbox") fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let rootReal;
  try { rootReal = fs.realpathSync(root); } catch { return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Root directory does not exist." }; }
  const target = path.join(rootReal, ...segs);
  if (cfg.ioMode === "send") {
    let real, st;
    try { real = fs.realpathSync(target); st = fs.lstatSync(real); } catch { return { ok: false, code: "SOURCE_NOT_FOUND", reason: "Source file not found." }; }
    if (!isInside(rootReal, real) || real === rootReal) return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Source path escapes allowed root." };
    if (!st.isFile()) return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Source path must be a regular file." };
    if (st.size > cfg.maxFileBytes) return { ok: false, code: "SOURCE_TOO_LARGE", reason: "Source file exceeds maximum allowed size." };
    return { ok: true, rootReal, targetPath: real, size: st.size, fileName: segs[segs.length - 1] };
  }
  let cur = rootReal;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let st = null;
    try { st = fs.lstatSync(cur); } catch (e) { if (!e || e.code !== "ENOENT") return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Cannot inspect parent directory." }; }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Parent path contains a symlink or non-directory." };
    } else {
      fs.mkdirSync(cur, { mode: 0o700 });
    }
  }
  let parentReal;
  try { parentReal = fs.realpathSync(cur); } catch { return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Parent directory resolution failed." }; }
  if (!isInside(rootReal, parentReal)) return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Destination directory escapes allowed root." };
  const destPath = path.join(parentReal, segs[segs.length - 1]);
  let existing = null;
  try { existing = fs.lstatSync(destPath); } catch (e) { if (!e || e.code !== "ENOENT") return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Cannot inspect destination path." }; }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) return { ok: false, code: "TRANSFER_PATH_INVALID", reason: "Destination exists and is not a regular file." };
    if (!cfg.overwrite) return { ok: false, code: "DEST_EXISTS", reason: "Destination file already exists." };
  }
  return { ok: true, rootReal, parentReal, targetPath: destPath, partPath: path.join(parentReal, ".agentmesh-xfer-" + cfg.transferId + ".part"), fileName: segs[segs.length - 1] };
}

function makeChannel(sendRaw, closeFn) {
  const queue = [];
  const waiters = [];
  let closedErr = null;
  return {
    sendRaw,
    close: closeFn,
    onFrame(buf) {
      if (waiters.length) waiters.shift().resolve(buf);
      else queue.push(buf);
    },
    onClose(err) {
      if (closedErr) return;
      closedErr = err || new Error("Connection closed");
      while (waiters.length) waiters.shift().reject(closedErr);
    },
    nextFrame(timeoutMs) {
      if (queue.length) return Promise.resolve(queue.shift());
      if (closedErr) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => {
        let t = null;
        const entry = {
          resolve(v) { if (t) clearTimeout(t); resolve(v); },
          reject(e) { if (t) clearTimeout(t); reject(e); },
        };
        if (timeoutMs) {
          t = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error("TIMEOUT"));
          }, timeoutMs);
        }
        waiters.push(entry);
      });
    },
  };
}

function attachTcpDecoder(sock, ch) {
  let buf = Buffer.alloc(0);
  sock.on("data", chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (len > MAX_FRAME) { ch.onClose(new Error("Frame too large")); sock.destroy(); return; }
      if (buf.length < 4 + len) break;
      const frame = Buffer.from(buf.subarray(4, 4 + len));
      buf = buf.subarray(4 + len);
      ch.onFrame(frame);
    }
  });
  sock.on("close", () => ch.onClose(new Error("Socket closed")));
  sock.on("error", err => ch.onClose(err));
}

async function handshakeAsClient(ch, secret, sessionId, timeoutMs) {
  const kp = crypto.generateKeyPairSync("x25519");
  const pubB64 = Buffer.from(kp.publicKey.export({ type: "spki", format: "der" })).toString("base64");
  const hello = { type: "hello", v: 1, sessionId, pubKey: pubB64, proof: proof(secret, "client-hello", sessionId, [pubB64]) };
  ch.sendRaw(Buffer.from(JSON.stringify(hello), "utf8"));
  const raw = await ch.nextFrame(timeoutMs);
  const msg = JSON.parse(raw.toString("utf8"));
  if (!msg || msg.type !== "hello_ack" || msg.v !== 1 || msg.sessionId !== sessionId || typeof msg.pubKey !== "string") {
    throw new Error("HANDSHAKE_FAILED");
  }
  if (!verifyProof(secret, "server-ack", sessionId, msg.proof, [msg.pubKey, pubB64])) {
    throw new Error("AUTH_FAILED");
  }
  return deriveKey(kp.privateKey, msg.pubKey, secret, sessionId);
}

async function handshakeAsServer(ch, secret, sessionId, timeoutMs) {
  const raw = await ch.nextFrame(timeoutMs);
  const msg = JSON.parse(raw.toString("utf8"));
  if (!msg || msg.type !== "hello" || msg.v !== 1 || msg.sessionId !== sessionId || typeof msg.pubKey !== "string") {
    throw new Error("HANDSHAKE_FAILED");
  }
  if (!verifyProof(secret, "client-hello", sessionId, msg.proof, [msg.pubKey])) {
    throw new Error("AUTH_FAILED");
  }
  const kp = crypto.generateKeyPairSync("x25519");
  const pubB64 = Buffer.from(kp.publicKey.export({ type: "spki", format: "der" })).toString("base64");
  const key = deriveKey(kp.privateKey, msg.pubKey, secret, sessionId);
  const ack = { type: "hello_ack", v: 1, sessionId, pubKey: pubB64, proof: proof(secret, "server-ack", sessionId, [pubB64, msg.pubKey]) };
  ch.sendRaw(Buffer.from(JSON.stringify(ack), "utf8"));
  return key;
}

async function tryDirectTcp(cand, secret, sessionId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = net.createConnection({ host: cand.ip, port: cand.port });
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(t); fn(v); };
    const t = setTimeout(() => { sock.destroy(); done(reject, { reason: "DIRECT_TIMEOUT" }); }, timeoutMs);
    sock.once("error", () => done(reject, { reason: "DIRECT_UNREACHABLE" }));
    sock.once("connect", async () => {
      activeSocket = sock;
      const ch = makeChannel(b => sock.write(wrapTcp(b)), () => sock.destroy());
      attachTcpDecoder(sock, ch);
      try {
        const key = await handshakeAsClient(ch, secret, sessionId, timeoutMs);
        done(resolve, { ch, key, transportKind: cand.kind });
      } catch {
        sock.destroy();
        if (activeSocket === sock) activeSocket = null;
        done(reject, { reason: "DIRECT_HANDSHAKE_FAILED" });
      }
    });
  });
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function openWebSocketOnce(url, kind, role, secret, sessionId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let opened = false;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      return reject(Object.assign(new Error(sanitizeErr(err)), { preOpen: true }));
    }
    ws.binaryType = "arraybuffer";
    activeWs = ws;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(t); fn(v); };
    const t = setTimeout(() => {
      try { ws.close(); } catch {}
      if (activeWs === ws) activeWs = null;
      done(reject, Object.assign(new Error("WebSocket timeout"), { preOpen: !opened }));
    }, timeoutMs);
    const ch = makeChannel(b => {
      if (ws.readyState !== 1) throw new Error("WebSocket closed");
      ws.send(b);
    }, () => { try { ws.close(); } catch {} });
    ws.addEventListener("message", ev => {
      if (ev.data instanceof Blob) {
        ev.data.arrayBuffer().then(ab => ch.onFrame(toBuf(ab))).catch(err => ch.onClose(err));
      } else {
        ch.onFrame(toBuf(ev.data));
      }
    });
    ws.addEventListener("close", () => {
      ch.onClose(new Error("WebSocket closed"));
      if (!settled) {
        if (activeWs === ws) activeWs = null;
        done(reject, Object.assign(new Error("WebSocket closed"), { preOpen: !opened }));
      }
    });
    ws.addEventListener("error", () => {
      ch.onClose(new Error("WebSocket error"));
      if (activeWs === ws) activeWs = null;
      done(reject, Object.assign(new Error("WebSocket connection failed"), { preOpen: !opened }));
    });
    ws.addEventListener("open", async () => {
      opened = true;
      try {
        const key = role === "client"
          ? await handshakeAsClient(ch, secret, sessionId, timeoutMs)
          : await handshakeAsServer(ch, secret, sessionId, timeoutMs);
        done(resolve, { ch, key, transportKind: kind });
      } catch (err) {
        try { ws.close(); } catch {}
        if (activeWs === ws) activeWs = null;
        done(reject, err);
      }
    });
  });
}

async function openWebSocket(url, kind, role, secret, sessionId, timeoutMs, maxConnectRetries) {
  const backoff = [300, 600, 1000, 1500, 2000];
  const retries = kind === "tunnel" ? (maxConnectRetries === undefined ? 5 : maxConnectRetries) : 0;
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 200) break;
    const perAttemptTimeout = kind === "tunnel" && attempt < retries
      ? Math.min(remaining, 8000)
      : remaining;
    try {
      return await openWebSocketOnce(url, kind, role, secret, sessionId, perAttemptTimeout);
    } catch (err) {
      lastErr = err;
      const msg = err && err.message ? String(err.message) : "";
      if (msg.includes("AUTH_FAILED") || msg.includes("HANDSHAKE_FAILED") || !err || !err.preOpen || attempt >= retries) {
        throw err;
      }
      const wait = Math.min(backoff[attempt] || 2000, Math.max(0, deadline - Date.now() - 200));
      if (wait <= 0) break;
      await sleepMs(wait);
    }
  }
  throw lastErr || new Error("WebSocket connection failed");
}

async function runSender(conn, cfg, info) {
  const sendDir = cfg.role === "server" ? DIR_S2C : DIR_C2S;
  const recvDir = cfg.role === "server" ? DIR_C2S : DIR_S2C;
  let sendSeq = 1n;
  let recvSeq = 1n;
  let lastAck = 0n;
  let ackWaiter = null;
  let remoteErr = null;
  let verified = null;
  const sendFrame = (ft, pt) => conn.ch.sendRaw(encFrame(conn.key, cfg.sessionId, sendDir, sendSeq++, ft, pt));

  const readLoop = (async () => {
    try {
      while (!verified && !remoteErr) {
        const raw = await conn.ch.nextFrame(60000);
        const f = decFrame(conn.key, cfg.sessionId, recvDir, recvSeq++, raw);
        if (f.ft === FT_ACK) {
          const msg = JSON.parse(f.pt.toString("utf8"));
          const ackSeq = BigInt(msg.ackSeq || 0);
          if (ackSeq > lastAck) lastAck = ackSeq;
          if (ackWaiter) { const w = ackWaiter; ackWaiter = null; w(); }
        } else if (f.ft === FT_VERIFIED) {
          verified = JSON.parse(f.pt.toString("utf8"));
          if (ackWaiter) { const w = ackWaiter; ackWaiter = null; w(); }
        } else if (f.ft === FT_ERROR) {
          remoteErr = JSON.parse(f.pt.toString("utf8"));
          if (ackWaiter) { const w = ackWaiter; ackWaiter = null; w(); }
        }
      }
    } catch (e) {
      if (!verified) remoteErr = { code: "TRANSFER_TRANSPORT_FAILED", reason: sanitizeErr(e) };
      if (ackWaiter) { const w = ackWaiter; ackWaiter = null; w(); }
    }
  })();

  sendFrame(FT_META, Buffer.from(JSON.stringify({ totalBytes: info.size, chunkSize: cfg.chunkSize, fileName: info.fileName }), "utf8"));
  const hash = crypto.createHash("sha256");
  const fh = await fsp.open(info.targetPath, "r");
  let pos = 0;
  let bytesSent = 0;
  try {
    const chunkBuf = Buffer.allocUnsafe(cfg.chunkSize);
    while (pos < info.size) {
      if (remoteErr) throw new Error(remoteErr.code || "TRANSFER_TRANSPORT_FAILED");
      const { bytesRead } = await fh.read(chunkBuf, 0, Math.min(cfg.chunkSize, info.size - pos), pos);
      if (bytesRead === 0) break;
      const slice = Buffer.from(chunkBuf.subarray(0, bytesRead));
      hash.update(slice);
      while (!remoteErr && (sendSeq - 1n) - lastAck >= 8n) {
        await new Promise(r => { ackWaiter = r; });
      }
      if (remoteErr) throw new Error(remoteErr.code || "TRANSFER_TRANSPORT_FAILED");
      sendFrame(FT_DATA, slice);
      pos += bytesRead;
      bytesSent += bytesRead;
    }
  } finally {
    await fh.close().catch(() => {});
  }
  const sha256 = hash.digest("hex");
  sendFrame(FT_DONE, Buffer.from(JSON.stringify({ totalBytes: bytesSent, sha256 }), "utf8"));
  await readLoop;
  if (remoteErr) return { ok: false, code: remoteErr.code || "TRANSFER_TRANSPORT_FAILED", reason: remoteErr.reason || "Remote transfer failed." };
  if (!verified || verified.ok !== true || verified.sha256 !== sha256) {
    return { ok: false, code: "TRANSFER_INTEGRITY_MISMATCH", reason: "Receiver did not confirm SHA-256 verification." };
  }
  return { ok: true, transportKind: conn.transportKind, bytesTransferred: bytesSent, sha256 };
}

async function runReceiver(conn, cfg, info) {
  const sendDir = cfg.role === "server" ? DIR_S2C : DIR_C2S;
  const recvDir = cfg.role === "server" ? DIR_C2S : DIR_S2C;
  let sendSeq = 1n;
  let recvSeq = 1n;
  const sendFrame = (ft, pt) => conn.ch.sendRaw(encFrame(conn.key, cfg.sessionId, sendDir, sendSeq++, ft, pt));
  const sendErr = (code, reason) => {
    try { sendFrame(FT_ERROR, Buffer.from(JSON.stringify({ code, reason: sanitizeErr(reason) }), "utf8")); } catch {}
  };

  const metaRaw = await conn.ch.nextFrame(30000);
  const metaF = decFrame(conn.key, cfg.sessionId, recvDir, recvSeq++, metaRaw);
  if (metaF.ft !== FT_META) { sendErr("TRANSFER_TRANSPORT_FAILED", "Expected META frame."); return { ok: false, code: "TRANSFER_TRANSPORT_FAILED", reason: "Expected META frame." }; }
  const meta = JSON.parse(metaF.pt.toString("utf8"));
  const totalBytes = Number(meta.totalBytes);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > cfg.maxFileBytes) {
    sendErr("SOURCE_TOO_LARGE", "Incoming file exceeds maxFileBytes.");
    return { ok: false, code: "SOURCE_TOO_LARGE", reason: "Incoming file exceeds maxFileBytes." };
  }

  activePart = info.partPath;
  const fh = await fsp.open(info.partPath, "wx", 0o600);
  const hash = crypto.createHash("sha256");
  let bytesWritten = 0;
  let chunks = 0;
  let doneMsg = null;
  try {
    while (!doneMsg) {
      const raw = await conn.ch.nextFrame(60000);
      const f = decFrame(conn.key, cfg.sessionId, recvDir, recvSeq++, raw);
      if (f.ft === FT_DATA) {
        if (bytesWritten + f.pt.length > totalBytes) {
          sendErr("TRANSFER_INTEGRITY_MISMATCH", "Received more bytes than declared.");
          throw Object.assign(new Error("Size overflow"), { xferCode: "TRANSFER_INTEGRITY_MISMATCH" });
        }
        await fh.write(f.pt, 0, f.pt.length, bytesWritten);
        hash.update(f.pt);
        bytesWritten += f.pt.length;
        chunks++;
        if (chunks % 4 === 0 || bytesWritten === totalBytes) {
          sendFrame(FT_ACK, Buffer.from(JSON.stringify({ ackSeq: String(f.seq), bytesReceived: bytesWritten }), "utf8"));
        }
      } else if (f.ft === FT_DONE) {
        doneMsg = JSON.parse(f.pt.toString("utf8"));
      } else if (f.ft === FT_ERROR) {
        const er = JSON.parse(f.pt.toString("utf8"));
        throw Object.assign(new Error(er.reason || "Sender failed"), { xferCode: er.code || "TRANSFER_TRANSPORT_FAILED" });
      }
    }
    await fh.sync();
    await fh.close();
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }

  const sha256 = hash.digest("hex");
  if (bytesWritten !== totalBytes || Number(doneMsg.totalBytes) !== bytesWritten || doneMsg.sha256 !== sha256) {
    sendErr("TRANSFER_INTEGRITY_MISMATCH", "SHA-256 or byte count mismatch.");
    return { ok: false, code: "TRANSFER_INTEGRITY_MISMATCH", reason: "SHA-256 or byte count mismatch." };
  }

  try {
    await fsp.rename(info.partPath, info.targetPath);
  } catch (err) {
    if (cfg.overwrite && err && (err.code === "EEXIST" || err.code === "EPERM")) {
      await fsp.unlink(info.targetPath);
      await fsp.rename(info.partPath, info.targetPath);
    } else {
      throw err;
    }
  }
  activePart = null;
  sendFrame(FT_VERIFIED, Buffer.from(JSON.stringify({ ok: true, bytesWritten, sha256 }), "utf8"));
  return { ok: true, transportKind: conn.transportKind, bytesTransferred: bytesWritten, sha256 };
}

const fbChunks = new Map();
const fbWaiters = new Map();

function requestFallback(stage, reason, waitMs) {
  return new Promise((resolve, reject) => {
    const key = String(stage);
    const timer = setTimeout(() => {
      fbWaiters.delete(key);
      fbChunks.delete(key);
      reject(Object.assign(new Error("Timed out waiting for fallback transport."), { xferCode: "TRANSFER_TIMEOUT" }));
    }, waitMs);
    fbWaiters.set(key, {
      resolve(val) { clearTimeout(timer); resolve(val); },
      reject(err) { clearTimeout(timer); reject(err); },
    });
    try { process.stdout.write("AGENTMESH_XFER_NEED_FALLBACK:" + key + ":" + reason + "\n"); } catch {}
  });
}

async function run(cfg) {
  if (startTimer) clearTimeout(startTimer);
  const info = preparePath(cfg);
  if (!info.ok) return fail(info.code, info.reason);
  const secret = Buffer.from(cfg.transferSecretB64, "base64");
  let conn = null;
  let fallbackReason = undefined;
  const directTimeoutMs = Math.max(300, Math.min(15000, Number(cfg.directTimeoutMs) || 1500));
  const fbWaitMs = Math.max(5000, Math.min(120000, Number(cfg.fallbackWaitTimeoutMs) || 45000));

  const tryWsStage = async (candidate, role, timeoutMs) => {
    const kind = candidate.kind === "tunnel" ? "tunnel" : "relay";
    return await openWebSocket(candidate.url, kind, role, secret, cfg.sessionId, timeoutMs);
  };

  if (cfg.role === "client") {
    const cands = Array.isArray(cfg.directCandidates) ? cfg.directCandidates : [];
    for (const cand of cands) {
      try {
        conn = await tryDirectTcp(cand, secret, cfg.sessionId, directTimeoutMs);
        break;
      } catch (err) {
        fallbackReason = err && err.reason ? err.reason : "DIRECT_UNREACHABLE";
      }
    }

    if (!conn) {
      if (cfg.wsCandidate && cfg.wsCandidate.url) {
        try {
          conn = await tryWsStage(cfg.wsCandidate, "client", 30000);
          if (!fallbackReason && cfg.fallbackReason) fallbackReason = cfg.fallbackReason;
        } catch (err) {
          const msg = sanitizeErr(err);
          if (msg.includes("AUTH_FAILED")) {
            return fail("TRANSFER_AUTH_FAILED", msg, fallbackReason ? { fallbackReason } : undefined);
          }
          if (cfg.wsCandidate.canFallback) {
            if (!fallbackReason) fallbackReason = "TUNNEL_UNAVAILABLE";
            let fb2;
            try {
              fb2 = await requestFallback(2, "TUNNEL_UNAVAILABLE", 30000);
            } catch (fbErr) {
              return fail((fbErr && fbErr.xferCode) || "TRANSFER_TIMEOUT", sanitizeErr(fbErr), { fallbackReason });
            }
            if (!fb2 || fb2.error || !fb2.url) {
              return fail((fb2 && fb2.error && fb2.error.code) || "TRANSFER_TRANSPORT_FAILED", (fb2 && fb2.error && fb2.error.reason) || msg, { fallbackReason });
            }
            try {
              conn = await tryWsStage(fb2, "client", 30000);
            } catch (err2) {
              const msg2 = sanitizeErr(err2);
              return fail(msg2.includes("AUTH_FAILED") ? "TRANSFER_AUTH_FAILED" : "TRANSFER_TRANSPORT_FAILED", msg2, { fallbackReason });
            }
          } else {
            return fail("TRANSFER_TRANSPORT_FAILED", msg, fallbackReason ? { fallbackReason } : undefined);
          }
        }
      } else if (cfg.canFallback) {
        let fb1;
        try {
          fb1 = await requestFallback(1, fallbackReason || "DIRECT_UNREACHABLE", fbWaitMs);
        } catch (fbErr) {
          return fail((fbErr && fbErr.xferCode) || "TRANSFER_TIMEOUT", sanitizeErr(fbErr), fallbackReason ? { fallbackReason } : undefined);
        }
        if (!fb1 || fb1.error || !fb1.url) {
          return fail((fb1 && fb1.error && fb1.error.code) || "TRANSFER_TRANSPORT_FAILED", (fb1 && fb1.error && fb1.error.reason) || "Fallback transport unavailable.", fallbackReason ? { fallbackReason } : undefined);
        }
        try {
          conn = await tryWsStage(fb1, "client", 30000);
          if (!fallbackReason && cfg.fallbackReason) fallbackReason = cfg.fallbackReason;
        } catch (err) {
          const msg = sanitizeErr(err);
          if (msg.includes("AUTH_FAILED")) {
            return fail("TRANSFER_AUTH_FAILED", msg, fallbackReason ? { fallbackReason } : undefined);
          }
          if (fb1.kind === "tunnel" && fb1.canFallback) {
            if (!fallbackReason) fallbackReason = "TUNNEL_UNAVAILABLE";
            let fb2;
            try {
              fb2 = await requestFallback(2, "TUNNEL_UNAVAILABLE", 30000);
            } catch (fbErr) {
              return fail((fbErr && fbErr.xferCode) || "TRANSFER_TIMEOUT", sanitizeErr(fbErr), { fallbackReason });
            }
            if (!fb2 || fb2.error || !fb2.url) {
              return fail((fb2 && fb2.error && fb2.error.code) || "TRANSFER_TRANSPORT_FAILED", (fb2 && fb2.error && fb2.error.reason) || msg, { fallbackReason });
            }
            try {
              conn = await tryWsStage(fb2, "client", 30000);
            } catch (err2) {
              const msg2 = sanitizeErr(err2);
              return fail(msg2.includes("AUTH_FAILED") ? "TRANSFER_AUTH_FAILED" : "TRANSFER_TRANSPORT_FAILED", msg2, { fallbackReason });
            }
          } else {
            return fail("TRANSFER_TRANSPORT_FAILED", msg, fallbackReason ? { fallbackReason } : undefined);
          }
        }
      } else if (cfg.relayUrl) {
        try {
          conn = await openWebSocket(cfg.relayUrl, "relay", "client", secret, cfg.sessionId, 30000);
          if (!fallbackReason && cfg.fallbackReason) fallbackReason = cfg.fallbackReason;
        } catch (err) {
          const msg = sanitizeErr(err);
          return fail(msg.includes("AUTH_FAILED") ? "TRANSFER_AUTH_FAILED" : "TRANSFER_TRANSPORT_FAILED", msg, fallbackReason ? { fallbackReason } : undefined);
        }
      } else {
        return fail("TRANSFER_TRANSPORT_FAILED", "No direct candidate reachable and fallback is disabled.", fallbackReason ? { fallbackReason } : undefined);
      }
    }
  } else {
    const serverCand = (cfg.wsCandidate && cfg.wsCandidate.url)
      ? cfg.wsCandidate
      : (cfg.relayUrl ? { url: cfg.relayUrl, kind: "relay" } : null);
    if (!serverCand) return fail("TRANSFER_CONFIG_INVALID", "WebSocket URL missing for peer-to-peer sender.");
    try {
      conn = await tryWsStage(serverCand, "server", 45000);
      if (cfg.fallbackReason) fallbackReason = cfg.fallbackReason;
    } catch (err) {
      const msg = sanitizeErr(err);
      return fail(msg.includes("AUTH_FAILED") ? "TRANSFER_AUTH_FAILED" : "TRANSFER_TRANSPORT_FAILED", msg);
    }
  }

  try {
    const res = cfg.ioMode === "send" ? await runSender(conn, cfg, info) : await runReceiver(conn, cfg, info);
    if (fallbackReason) res.fallbackReason = fallbackReason;
    conn.ch.close();
    if (res.ok) finish(res, 0);
    else finish(res, 1);
  } catch (err) {
    try { conn.ch.close(); } catch {}
    const code = err && err.xferCode ? err.xferCode : "TRANSFER_TRANSPORT_FAILED";
    fail(code, sanitizeErr(err), fallbackReason ? { fallbackReason } : undefined);
  }
}

try { if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(true); } catch {}
process.stdin.setEncoding("utf8");
let lineBuf = "";
const chunks = [];
let started = false;

startTimer = setTimeout(() => {
  if (!started) fail("TRANSFER_TIMEOUT", "Timed out waiting for worker configuration.");
}, 20000);

process.stdin.on("data", data => {
  lineBuf += data;
  let nl;
  while ((nl = lineBuf.search(/[\r\n]/)) >= 0) {
    const line = lineBuf.slice(0, nl).trim();
    lineBuf = lineBuf.slice(nl + 1);
    if (!line) continue;
    if (!started) {
      if (line.startsWith("CFG:")) {
        chunks.push(line.slice(4));
      } else if (line === "CFG_END") {
        started = true;
        let cfg;
        try {
          cfg = JSON.parse(Buffer.from(chunks.join(""), "base64").toString("utf8"));
        } catch {
          return fail("TRANSFER_CONFIG_INVALID", "Worker received malformed configuration.");
        }
        run(cfg).catch(err => fail("TRANSFER_TRANSPORT_FAILED", sanitizeErr(err)));
      }
      continue;
    }
    if (line.startsWith("FB:")) {
      const rest = line.slice(3);
      const sep = rest.indexOf(":");
      if (sep > 0) {
        const stage = rest.slice(0, sep);
        const part = rest.slice(sep + 1);
        let list = fbChunks.get(stage);
        if (!list) { list = []; fbChunks.set(stage, list); }
        list.push(part);
      }
    } else if (line.startsWith("FB_END:")) {
      const stage = line.slice(7).trim();
      const waiter = fbWaiters.get(stage);
      const parts = fbChunks.get(stage) || [];
      fbWaiters.delete(stage);
      fbChunks.delete(stage);
      if (waiter) {
        try {
          waiter.resolve(JSON.parse(Buffer.from(parts.join(""), "base64").toString("utf8")));
        } catch {
          waiter.reject(Object.assign(new Error("Worker received malformed fallback config."), { xferCode: "TRANSFER_CONFIG_INVALID" }));
        }
      }
    }
  }
});
process.stdin.resume();
process.stdout.write(READY + "\n");
`;

export function buildRemoteWorkerSource(): string {
  return WORKER_SCRIPT.trim();
}
