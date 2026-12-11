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

test("power presets have built-in defaults and accept per-field TOML overrides", () => {
  const root = mkdtempSync(join(tmpdir(), "deck-power-config-"));
  const cfg = join(root, "deck.toml");
  try {
    writeFileSync(cfg, "");
    expect(loadConfig(cfg).powerPresets).toEqual({
      1: { name: "无限制", gpuPowerW: null, cpuMaxMhz: null },
      2: { name: "均衡", gpuPowerW: 360, cpuMaxMhz: 5400 },
      3: { name: "低能耗", gpuPowerW: 250, cpuMaxMhz: 4200 },
      4: { name: "静音", gpuPowerW: 180, cpuMaxMhz: 3200 },
    });
    writeFileSync(cfg, `[power_presets.2]
name = "自定义"
gpu_power_w = 280.5
[power_presets.4]
cpu_max_mhz = 0`);
    expect(loadConfig(cfg).powerPresets).toMatchObject({
      2: { name: "自定义", gpuPowerW: 280.5, cpuMaxMhz: 5400 },
      3: { name: "低能耗", gpuPowerW: 250, cpuMaxMhz: 4200 },
      4: { name: "静音", gpuPowerW: 180, cpuMaxMhz: null },
    });
    writeFileSync(cfg, "[power_presets.1]\ngpu_power_w = 250");
    expect(() => loadConfig(cfg)).toThrow("1 档恢复默认上限");
    writeFileSync(cfg, "[power_presets.2]\ncpu_max_mhz = 2.5");
    expect(() => loadConfig(cfg)).toThrow("power_presets.2.cpu_max_mhz");
  } finally { rmSync(root, { recursive: true, force: true }); }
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
