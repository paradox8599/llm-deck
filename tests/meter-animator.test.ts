import { afterEach, expect, setSystemTime, test } from "bun:test";
import { NumberAnimator } from "../src/ui/number-animator";

afterEach(() => setSystemTime());

test("meter fill ratios show their first value immediately and ease out over 300 ms", () => {
  const meter = new NumberAnimator();
  setSystemTime(1000);
  expect(meter.value("gpu.util", 0)).toBe(0);
  expect(meter.active).toBe(false);
  expect(meter.value("gpu.util", 1)).toBe(0);
  expect(meter.active).toBe(true);

  for (const [time, value] of [[999, 0], [1075, 0.578125], [1150, 0.875], [1225, 0.984375], [1300, 1]] as const) {
    setSystemTime(time);
    expect(meter.value("gpu.util", 1)).toBe(value);
  }
  expect(meter.active).toBe(false);
  expect(meter.value("gpu.util", 1 - 1e-7)).toBe(1);
  expect(meter.active).toBe(false);
});

test("retargeting starts at the current fill ratio, and missing ratios discard history immediately", () => {
  const meter = new NumberAnimator();
  setSystemTime(1000);
  expect(meter.value("engine.input", 0)).toBe(0);
  expect(meter.value("engine.input", 1)).toBe(0);
  setSystemTime(1150);
  expect(meter.value("engine.input", 1)).toBe(0.875);
  expect(meter.value("engine.input", 0.125)).toBe(0.875);
  setSystemTime(1300);
  expect(meter.value("engine.input", 0.125)).toBe(0.21875);
  expect(meter.value("engine.input", undefined)).toBeUndefined();
  expect(meter.active).toBe(false);
  expect(meter.value("engine.input", 0.25)).toBe(0.25);
  expect(meter.active).toBe(false);
});
