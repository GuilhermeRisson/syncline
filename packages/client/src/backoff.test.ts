import { describe, expect, it } from "vitest";
import { backoffDelay } from "./backoff";

const opts = { baseMs: 1000, maxMs: 30_000 };

describe("backoffDelay", () => {
  it("grows exponentially with the attempt number", () => {

    const delays = [0, 1, 2, 3, 4].map((attempt) => backoffDelay(attempt, { ...opts, random: () => 1 }));
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000]);
  });

  it("never exceeds maxMs", () => {

    expect(backoffDelay(10, { ...opts, random: () => 1 })).toBe(30_000);
    expect(backoffDelay(50, { ...opts, random: () => 1 })).toBe(30_000);
  });

  it("uses the injected random for jitter", () => {
    expect(backoffDelay(3, { ...opts, random: () => 0.5 })).toBe(4000);
    expect(backoffDelay(3, { ...opts, random: () => 0 })).toBe(0);
  });

  it("stays between 0 and the cap with the default Math.random", () => {
    for (let i = 0; i < 100; i++) {
      const delay = backoffDelay(3, opts);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(8000);
    }
  });
});