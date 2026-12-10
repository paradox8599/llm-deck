import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { assembleFragments } from "../src/fragments";
import { resolveBinary } from "../src/platform/paths";

test("Windows binary names use the native executable and preserve drive and UNC roots", () => {
  const root = "C:\\deck";
  for (const [input, expected] of [
    ["bin\\tool", "C:\\deck\\bin\\tool.exe"], ["../bin/tool.exe", "C:\\bin\\tool.exe"],
    ["D:/bin/tool", "D:\\bin\\tool.exe"], ["\\\\share\\tools\\tool.exe", "\\\\share\\tools\\tool.exe"],
    ["tool.cmd", "tool.exe"], ["tool", "tool.exe"],
  ]) expect(resolveBinary(root, input, true)).toBe(expected);
  expect(resolveBinary("/opt/deck", "tool", false)).toBe("tool");
});

test("fragment assembly snapshots only the selected files, with exact destination names", () => {
  const root = mkdtempSync(join(tmpdir(), "deck-fragments-"));
  const cfg = join(root, "deck.toml");
  const source = join(root, "model.swap.yaml");
  try {
    writeFileSync(cfg, `[llama_swap]\ncwd="."\n[llama_swap.fragments]\n"chat.yaml"="model.swap.yaml"
[llama_swap.env]\nENGINE="base"\nSHARED="1"\n[workers.env]\nENGINE="demo"`);
    writeFileSync(source, "models: {}");
    const config = loadConfig(cfg);
    expect(config.cwd).toBe(root);
    expect(config.env).toEqual({ ENGINE: "demo", SHARED: "1" });
    const first = assembleFragments(config)!;
    const second = assembleFragments(config)!;
    expect(first).not.toBe(second);
    expect(readdirSync(first)).toEqual(["chat.yaml"]);
    expect(readFileSync(join(first, "chat.yaml"), "utf8")).toBe("models: {}");
    rmSync(source);
    expect(() => assembleFragments(config)).toThrow();
    expect(readdirSync(config.logDir)).toHaveLength(2);
    writeFileSync(cfg, `[llama_swap.fragments]\n"../escape.yaml"="model.swap.yaml"`);
    expect(() => loadConfig(cfg)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
