import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

export async function executable(name: "agentmesh-node" | "paseo", override: string | null) {
  const names = process.platform === "win32"
    ? [name + ".exe", name + ".cmd", name + ".bat"] : [name];
  const candidates = override ? [override] : (process.env.PATH ?? "").split(delimiter)
    .filter(isAbsolute).flatMap(dir => names.map(name => join(dir, name)));
  for (const path of candidates) {
    if (!isAbsolute(path)) continue;
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Continue only through PATH, never past a configured override. */ }
  }
  return null;
}
