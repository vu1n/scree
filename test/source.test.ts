import { describe, expect, it } from "bun:test";

import { check, gens, Source } from "../src/index.ts";

const sequence = (seed: number, iteration: number) => {
  const source = Source.of(seed, iteration);
  return Array.from({ length: 8 }, () => source.u32());
};

describe("Source", () => {
  it("draws the same sequence for the same seed and iteration, and another for any other", () => {
    expect(sequence(7, 3)).toEqual(sequence(7, 3));
    expect(sequence(7, 3)).not.toEqual(sequence(7, 4));
    expect(sequence(7, 3)).not.toEqual(sequence(8, 3));
  });

  it("keeps int within its bounds, both ends included", async () => {
    await check(
      "int stays in bounds",
      gens.tuple(gens.int(0, 0xffffffff), gens.int(-1e15, 1e15), gens.int(0, 1e15)),
      ([seed, lo, span]) => {
        const source = Source.of(seed, 0);
        const hi = Math.min(lo + span, Number.MAX_SAFE_INTEGER);
        for (let i = 0; i < 20; i++) {
          const x = source.int(lo, hi);
          expect(Number.isSafeInteger(x) && x >= lo && x <= hi).toBe(true);
        }
      },
      { regressions: false },
    );
  });

  it("draws every value of a small range about equally often", () => {
    const source = Source.of(1, 0);
    const counts = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 60_000; i++) counts[source.int(0, 5)]!++;
    for (const count of counts) expect(Math.abs(count - 10_000)).toBeLessThan(500);
    const both = new Set(Array.from({ length: 200 }, () => source.int(-1, 1)));
    expect([...both].sort()).toEqual([-1, 0, 1]);
  });

  it("refuses a range it cannot draw from", () => {
    const source = Source.of(1, 0);
    expect(() => source.int(2, 1)).toThrow("scree: Source.int needs safe integers lo <= hi");
    expect(() => source.int(0, 2 ** 60)).toThrow("scree: Source.int");
    expect(() => source.pick([])).toThrow("scree: Source.pick");
  });
});
