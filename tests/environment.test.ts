import { expect, test } from "bun:test";
import { stripEnvironment } from "../src/supervisor";

test("Windows drops every case variant of a secret environment name", () => {
  const env: Record<string, string> = { TUNNEL_TOKEN: "a", Tunnel_Token: "b", tunnel_token: "c", KEEP: "1" };
  stripEnvironment(env, "TUNNEL_TOKEN", true);
  expect(env).toEqual({ KEEP: "1" });
});

test("POSIX only drops the exact environment name", () => {
  const env: Record<string, string> = { TUNNEL_TOKEN: "a", tunnel_token: "b" };
  stripEnvironment(env, "TUNNEL_TOKEN", false);
  expect(env).toEqual({ tunnel_token: "b" });
});
