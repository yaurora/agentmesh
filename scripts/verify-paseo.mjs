import { verifyInstallation } from "./paseo-build.mjs";

const [candidate, home, since] = process.argv.slice(2);
if (!candidate || !home || !Number.isFinite(Date.parse(since))) {
  throw new Error("Usage: node scripts/verify-paseo.mjs CANDIDATE PASEO_HOME INSTALL_OR_RELOAD_START_ISO");
}
try {
  const result = verifyInstallation(candidate, home, Date.parse(since));
  console.log(JSON.stringify(result));
  if (result.status !== "match") process.exitCode = 1;
} catch {
  console.error("Build unknown. Check the selected daemon, installation, recent startup logs and package files.");
  process.exitCode = 1;
}
