import { dlopen } from "bun:ffi";

export function initConsole(): () => void {
  if (!process.stdin.isTTY && !process.stdout.isTTY) return () => {};
  const dll = dlopen("kernel32.dll", {
    GetConsoleCP: { args: [], returns: "u32" },
    GetConsoleOutputCP: { args: [], returns: "u32" },
    SetConsoleCP: { args: ["u32"], returns: "i32" },
    SetConsoleOutputCP: { args: ["u32"], returns: "i32" },
  });
  const k = dll.symbols;
  const input = process.stdin.isTTY ? k.GetConsoleCP() : 0;
  const output = process.stdout.isTTY ? k.GetConsoleOutputCP() : 0;
  const setInput = input && input !== 65001 && k.SetConsoleCP(65001);
  const setOutput = output && output !== 65001 && k.SetConsoleOutputCP(65001);
  return () => {
    if (setInput) k.SetConsoleCP(input);
    if (setOutput) k.SetConsoleOutputCP(output);
    dll.close();
  };
}
