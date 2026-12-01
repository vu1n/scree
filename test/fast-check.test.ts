import { describe, expect, it } from "bun:test";
import fc from "fast-check";

import { explore, Source, verify } from "../src/index.ts";
import { fromFastCheck } from "../src/fast-check.ts";

const doubled = fc.array(fc.nat(50).map((n) => n * 2));
const op = fc.oneof(
  fc.record({
    kind: fc.constant("commit" as const),
    items: fc.array(fc.constantFrom("say", "ask"), { minLength: 1 }),
  }),
  fc.record({ kind: fc.constant("tick" as const), minutes: fc.integer({ min: 1, max: 3 }) }),
);

describe("fromFastCheck", () => {
  it("keeps the laws for arbitraries with and without context-free shrinking", async () => {
    await verify(fromFastCheck(fc.array(fc.integer())), { tests: 300 });
    await verify(fromFastCheck(doubled), { tests: 300 });
    await verify(fromFastCheck(fc.array(op)), { tests: 300 });
  });

  it("draws the same value from the same seed and iteration", () => {
    const generator = fromFastCheck(fc.array(op));
    expect(generator.draw(Source.of(9, 4), 10)).toEqual(
      fromFastCheck(fc.array(op)).draw(Source.of(9, 4), 10),
    );
    expect(generator.draw(Source.of(9, 4), 10)).not.toEqual(generator.draw(Source.of(9, 5), 10));
  });

  it("shrinks through mapped arbitraries the way fast-check does", async () => {
    const report = await explore("few doubled", fromFastCheck(doubled), (xs) => xs.length < 3, {
      regressions: false,
      seed: 2,
    });
    expect(report.failures[0]!.counterexample).toEqual([0, 0, 0]);
  });

  it("replays a failure to the same counterexample", async () => {
    const property = (ops: ReadonlyArray<{ readonly kind: string }>) =>
      ops.filter((o) => o.kind === "tick").length < 2;
    const first = await explore("two ticks", fromFastCheck(fc.array(op)), property, {
      regressions: false,
      seed: 5,
    });
    const again = await explore("two ticks", fromFastCheck(fc.array(op)), property, {
      regressions: false,
      replay: first.failures[0]!.replay,
    });
    expect(again.failures[0]!.counterexample).toEqual(first.failures[0]!.counterexample);
    expect(first.failures[0]!.counterexample).toEqual([
      { kind: "tick", minutes: 1 },
      { kind: "tick", minutes: 1 },
    ]);
  });
});
