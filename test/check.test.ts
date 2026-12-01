import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assume,
  check,
  explore,
  gens,
  ScreeFailure,
  signature,
  target,
  type Config,
} from "../src/index.ts";

const numbers = gens.array(gens.int(0, 100));
const fresh = (): string => mkdtempSync(join(tmpdir(), "scree-regressions-"));
const quiet: Config = { regressions: false, seed: 11 };

const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("SCREE_")) delete process.env[key];
  Object.assign(process.env, saved);
});

describe("check", () => {
  it("returns a passing report", async () => {
    const report = await check(
      "sum is order-free",
      numbers,
      (xs) => {
        const sum = (ys: ReadonlyArray<number>) => ys.reduce((a, b) => a + b, 0);
        return sum(xs) === sum([...xs].reverse());
      },
      quiet,
    );
    expect(report).toMatchObject({ status: "passed", tests: 100, discarded: 0, failures: [] });
  });

  it("throws a failure shrunk to the smallest counterexample", async () => {
    const error = await check(
      "all below 50",
      numbers,
      (xs) => xs.every((x) => x < 50),
      quiet,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ScreeFailure);
    const failure = (error as ScreeFailure).report.failures[0]!;
    expect(failure.counterexample).toEqual([50]);
    expect(failure.signature).toBe("returned false");
    expect(String(error)).toContain("counterexample: [ 50 ]");
    expect(String(error)).toContain(`reproduce: SCREE_REPLAY=${failure.replay}`);
  });

  it("replays a failure from its seed and iteration alone, to the same original and counterexample", async () => {
    const property = (xs: ReadonlyArray<number>) => xs.length < 4 || xs[1]! <= xs[2]!;
    const first = await explore("third not below second", numbers, property, quiet);
    const failure = first.failures[0]!;
    const replayed = await explore("third not below second", numbers, property, {
      regressions: false,
      replay: failure.replay,
    });
    expect(replayed.failures[0]!.original).toEqual(failure.original);
    expect(replayed.failures[0]!.counterexample).toEqual(failure.counterexample);
    process.env.SCREE_REPLAY = failure.replay;
    const fromEnv = await explore("third not below second", numbers, property, {
      regressions: false,
    });
    expect(fromEnv.failures[0]!.counterexample).toEqual(failure.counterexample);
  });

  it("remembers a failure and replays it first on the next run, even with another seed", async () => {
    const dir = fresh();
    let broken = true;
    const property = (xs: ReadonlyArray<number>) => !broken || !xs.includes(77);
    const first = await explore("no 77", numbers, property, { regressions: dir, seed: 1 });
    expect(first.status).toBe("failed");
    const lines = readFileSync(join(dir, "no-77.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      replay: first.failures[0]!.replay,
      counterexample: "[ 77 ]",
    });

    const again = await explore("no 77", numbers, property, {
      regressions: dir,
      seed: 2,
      tests: 1,
    });
    expect(again.regressions).toMatchObject({ replayed: 1, failing: 1, stale: 0 });
    expect(again.failures[0]).toMatchObject({ remembered: true, counterexample: [77] });

    broken = false;
    const fixed = await explore("no 77", numbers, property, { regressions: dir, seed: 3 });
    expect(fixed).toMatchObject({ status: "passed", regressions: { replayed: 1, failing: 0 } });
    expect(readFileSync(join(dir, "no-77.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("flags a remembered failure whose generator has changed since", async () => {
    const dir = fresh();
    await explore("changed", numbers, (xs) => xs.length < 3, { regressions: dir, seed: 1 });
    const report = await explore("changed", gens.array(gens.int(0, 99)), () => true, {
      regressions: dir,
    });
    expect(report.regressions).toMatchObject({ replayed: 1, stale: 1 });
  });

  it("refuses a regressions file it cannot read", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "torn.jsonl"), '{"replay":\n');
    expect(explore("torn", numbers, () => true, { regressions: dir })).rejects.toThrow("scree: ");
  });

  it("collects as many distinct failures as asked, each with its own signature", async () => {
    const report = await explore(
      "two ways to fail",
      gens.int(0, 1000),
      (x) => {
        if (x % 7 === 3) throw new RangeError("seven");
        if (x > 900) {
          signature("too big");
          return false;
        }
        return true;
      },
      { ...quiet, failures: 2, tests: 2000 },
    );
    const [seven, big] = [...report.failures].sort((a, b) =>
      a.signature.localeCompare(b.signature),
    );
    expect(seven!.signature).toMatch(/^RangeError at test\/check\.test\.ts:\d+$/);
    expect(seven!.counterexample % 7).toBe(3);
    expect(big).toMatchObject({ signature: "too big", counterexample: 901 });
  });

  it("discards cases that fail an assumption, and gives up when nearly all do", async () => {
    const report = await explore(
      "even halves",
      gens.int(0, 100),
      (x) => {
        assume(x % 2 === 0);
        return (x / 2) * 2 === x;
      },
      quiet,
    );
    expect(report.status).toBe("passed");
    expect(report.discarded).toBeGreaterThan(30);
    const hopeless = await explore("hopeless", gens.int(0, 100), (x) => assume(x > 1000), {
      ...quiet,
      tests: 10,
    });
    expect(hopeless).toMatchObject({ status: "gave up", discarded: 101 });
  });

  it("awaits async properties and shrinks through them", async () => {
    const report = await explore(
      "async",
      numbers,
      async (xs) => {
        await Promise.resolve();
        return xs.length < 3;
      },
      quiet,
    );
    expect(report.failures[0]!.counterexample).toEqual([0, 0, 0]);
  });

  it("takes its settings from SCREE_ variables over the code", async () => {
    process.env.SCREE_TESTS = "7";
    process.env.SCREE_SEED = "5";
    const report = await explore("env", numbers, () => true, { ...quiet, tests: 1000, seed: 9 });
    expect(report).toMatchObject({ tests: 7, seed: 5 });
    process.env.SCREE_TESTS = "lots";
    expect(explore("env", numbers, () => true, quiet)).rejects.toThrow(
      'scree: SCREE_TESTS must be a whole number, got "lots"',
    );
  });

  it("stops drawing new cases when the time budget runs out", async () => {
    const report = await explore(
      "slow",
      gens.int(0, 9),
      async () => {
        await Bun.sleep(5);
        return true;
      },
      { ...quiet, tests: 10_000, budgetMs: 50 },
    );
    expect(report.status).toBe("passed");
    expect(report.tests).toBeLessThan(100);
  });

  it("refuses signature() outside a property", () => {
    expect(() => signature("x")).toThrow("scree: signature() called outside a property");
  });
});

describe("target", () => {
  const sortedPrefix = (xs: ReadonlyArray<number>): number => {
    let n = Math.min(xs.length, 1);
    while (n < xs.length && xs[n - 1]! < xs[n]!) n++;
    return n;
  };
  const ascending = gens.array(gens.int(0, 1000), { max: 30 });
  const climb = (xs: ReadonlyArray<number>) => {
    target(sortedPrefix(xs));
    return sortedPrefix(xs) < 10;
  };

  it("climbs a score by mutating the best inputs, where random draws stall", async () => {
    const random = await explore("ten ascending", ascending, climb, {
      ...quiet,
      seed: 1,
      tests: 2000,
      poolSize: 0,
    });
    expect(random).toMatchObject({ status: "passed", mutants: 0 });
    expect(random.target!.score).toBeLessThan(9);

    const search = await explore("ten ascending", ascending, climb, {
      ...quiet,
      seed: 1,
      tests: 2000,
    });
    expect(search.status).toBe("failed");
    expect(search.mutants).toBeGreaterThan(0);
    expect(search.target!.score).toBe(9);
    expect(search.failures[0]!.replay).toMatch(/^1:\d+(\/\d+)+$/);
  });

  it("replays a mutant from its lineage alone, to the same original and counterexample", async () => {
    const first = await explore("ten ascending", ascending, climb, {
      ...quiet,
      seed: 1,
      tests: 2000,
    });
    const failure = first.failures[0]!;
    const replayed = await explore("ten ascending", ascending, climb, {
      regressions: false,
      replay: failure.replay,
    });
    expect(replayed.failures[0]!.original).toEqual(failure.original);
    expect(replayed.failures[0]!.counterexample).toEqual(failure.counterexample);
  });

  it("refuses target() outside a property, or with a score that is not finite", async () => {
    expect(() => target(1)).toThrow("scree: target() called outside a property");
    const report = await explore("nan", gens.int(0, 1), () => target(Number.NaN), quiet);
    expect(report.failures[0]!.message).toContain("scree: target() needs a finite score, got NaN");
  });
});
