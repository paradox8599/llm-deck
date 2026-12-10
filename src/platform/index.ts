import { startHost as linuxHost } from "./linux/host";
import { createProcessTree as posixProcesses } from "./linux/process";
import { startHost as windowsHost } from "./windows/host";
import { createProcessTree as windowsProcesses } from "./windows/process";
import { initConsole as windowsConsole } from "./windows/console";
import { resolveBinary } from "./paths";
import type { Platform } from "./types";

const windows = process.platform === "win32";
const unsupportedHost: Platform["startHost"] = (_, log) => {
  log("Host metrics unavailable on this platform");
  return async () => {};
};

// Backends open native handles only on use; mock sessions need no hardware.
export const platform: Platform = {
  startHost: windows ? windowsHost : process.platform === "linux" ? linuxHost : unsupportedHost,
  createProcessTree: windows ? windowsProcesses : posixProcesses,
  initConsole: windows ? windowsConsole : () => () => {},
  resolveBinary: (directory, name) => resolveBinary(directory, name, windows),
};
