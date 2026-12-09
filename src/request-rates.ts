import type { EngineRecord } from "./types";

type Measurements = Pick<EngineRecord, "status" | "http" | "input" | "output" | "prefill" | "decode">;

/** A failed request or a stage with no tokens has no throughput sample. */
export function withRequestRates<T extends Measurements>(row: T): T {
  const failed = row.status === "Error" || (row.http ?? 0) >= 400;
  const valid = (tokens?: number, speed?: number) =>
    !failed && tokens != null && tokens > 0 && speed != null && Number.isFinite(speed) && speed > 0
      ? speed : undefined;
  return { ...row, prefill: valid(row.input, row.prefill), decode: valid(row.output, row.decode) };
}
