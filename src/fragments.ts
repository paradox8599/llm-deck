import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";

/** Snapshot the exact allowlist; concurrent launches never share a config.d. */
export function assembleFragments(config: Config): string | undefined {
  const entries = Object.entries(config.fragments);
  if (!entries.length) return config.configDir;
  mkdirSync(config.logDir, { recursive: true });
  const run = config.runDir ?? mkdtempSync(join(config.logDir, "run-"));
  const dir = join(run, "config.d");
  mkdirSync(dir);
  try {
    for (const [dest, source] of entries) copyFileSync(source, join(dir, dest));
    return dir;
  } catch (error) {
    rmSync(config.runDir ? dir : run, { recursive: true, force: true });
    throw error;
  }
}
