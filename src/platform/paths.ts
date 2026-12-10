import { posix, win32 } from "node:path";

export function resolveBinary(directory: string, name: string, windows: boolean): string {
  if (!windows) return name.includes("/") ? posix.resolve(directory, name) : name;
  // shell:false must launch a native executable, even if PATH also contains a cmd shim.
  const native = /\.(cmd|bat)$/i.test(name) ? name.replace(/\.(cmd|bat)$/i, ".exe")
    : win32.extname(name) ? name : `${name}.exe`;
  if (/^[a-z]:[^\\/]/i.test(native)) throw new Error("请为驱动器路径指定绝对路径");
  return /[/\\]/.test(native) ? win32.resolve(directory, native) : native;
}
