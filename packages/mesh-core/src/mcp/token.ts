import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { checkOwnerOnly } from "../windows-acl.js";
import { MeshError } from "../client/errors.js";

export async function bridgeToken(dataDir: string) {
  const path = join(dataDir, "bridge.token");
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const dir = await lstat(dataDir);
    const unix = process.platform !== "win32";
    if (!dir.isDirectory() || (unix && (dir.uid !== process.geteuid!() || (dir.mode & 0o022)))) throw new Error();
    let created = true;
    const file = await open(path, "wx", 0o600).catch(async error => {
      if (error.code !== "EEXIST" || !(await lstat(path)).isFile()) throw error;
      created = false;
      return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    });
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (!created && stat.size !== 64)) throw new Error();
      if (unix) {
        if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) throw new Error();
      } else {
        // Restrict the empty file before writing any secret.
        await checkOwnerOnly([path], created ? "initialize" : "verify");
      }
      if (created) {
        const token = randomBytes(32).toString("hex");
        await file.writeFile(token);
        return token;
      }
      const token = await file.readFile("utf8");
      if (!/^[0-9a-f]{64}$/.test(token)) throw new Error();
      return token;
    } finally {
      await file.close();
    }
  } catch {
    throw new MeshError("PERMISSIONS", "Check the plugin directory and bridge.token ownership, contents and mode 0600 or owner-only ACL.");
  }
}
