import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";
import { MeshError } from "../client/errors.js";
import { checkOwnerOnly } from "../windows-acl.js";

function permissions(): never {
  throw new MeshError("PERMISSIONS", "Check owner-only anchor directory and file permissions.", 403);
}

export async function ensureOwnerDirectory(dir: string) {
  try {
    await checkDirectory(dir);
  } catch { permissions(); }
}

async function checkDirectory(dir: string) {
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory()) permissions();
  if (process.platform === "win32") await checkOwnerOnly([dir], created ? "initialize" : "verify");
  else if (stat.uid !== process.geteuid!() || (stat.mode & 0o077) !== 0) permissions();
}

export async function readOwnerFile<T>(file: string, schema: z.ZodType<T>, maxBytes = 8192): Promise<T | undefined> {
  const contents = await readOwnerBytes(file, maxBytes);
  if (contents === undefined) return undefined;
  try {
    return schema.parse(JSON.parse(contents.toString("utf8")));
  } catch {
    throw new MeshError("INVALID_RESPONSE", "Invalid persisted anchor data.", 400);
  }
}

export async function readOwnerBytes(file: string, maxBytes: number): Promise<Buffer | undefined> {
  try {
    await checkDirectory(dirname(file));
    const pathStat = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!pathStat) return undefined;
    if (!pathStat.isFile()) permissions();
    const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await fh.stat();
      if (!stat.isFile() || stat.ino !== pathStat.ino || stat.dev !== pathStat.dev || stat.size > maxBytes) permissions();
      // An exclusive key publication briefly has two names until its temp link is removed.
      if (stat.nlink !== 1 && (await fh.stat()).nlink !== 1) permissions();
      if (process.platform === "win32") await checkOwnerOnly([file], "verify");
      else if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) permissions();
      const contents = await fh.readFile();
      if (contents.length > maxBytes) permissions();
      return contents;
    } finally {
      await fh.close();
    }
  } catch { permissions(); }
}

/** Exclusive publication returns false if another process created the installation key first. */
export async function writeOwnerFile(file: string, data: unknown, exclusive = false): Promise<boolean> {
  return writeOwnerBytes(file, Buffer.from(JSON.stringify(data)), exclusive);
}

export async function writeOwnerBytes(file: string, data: Buffer, exclusive = false): Promise<boolean> {
  const temp = `${file}.${randomUUID()}`;
  try {
    await checkDirectory(dirname(file));
    const fh = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let published = false;
    try {
      try {
        if (process.platform === "win32") await checkOwnerOnly([temp], "initialize");
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      if (exclusive) {
        try {
          await link(temp, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw error;
        }
      } else {
        await rename(temp, file);
        published = true;
      }
      return true;
    } finally {
      if (!published) await unlink(temp);
    }
  } catch { permissions(); }
}
