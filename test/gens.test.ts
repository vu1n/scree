import { describe, expect, it } from "bun:test";

import { explore, gen, gens, Source, verify, type Gen } from "../src/index.ts";

type Tree = { readonly left: Tree; readonly key: number; readonly right: Tree } | null;
const tree: Gen<Tree> = gens.lazy("tree", () =>
  gens.frequency<Tree>(
    [3, gens.constant(null)],
    [1, gens.record({ left: tree, key: gens.int(0, 9), right: tree })],
  ),
);

const BUILT_INS: ReadonlyArray<Gen<unknown>> = [
  gens.int(-5, 5),
  gens.int(3, 1_000_000),
  gens.int(-1_000_000, -3),
  gens.int(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  gens.edges(-128, 127),
  gens.integer(0, 255),
  gens.float(-1, 1),
  gens.float(2.5, 1e9),
  gens.bool,
  gens.constant("x"),
  gens.elements("a", "b", "c"),
  gens.oneOf(gens.int(0, 9), gens.constant("ten")),
  gens.array(gens.int(0, 9)),
  gens.array(gens.bool, { min: 2, max: 5 }),
  gens.string(),
  gens.string(gens.elements("x", "y"), { min: 1, max: 3 }),
  gens.tuple(gens.int(0, 3), gens.string(), gens.bool),
  gens.record({ id: gens.nat(100), name: gens.string(), tags: gens.array(gens.string()) }),
  gens.option(gens.int(1, 9)),
  gens.array(gens.option(gens.tuple(gens.bool, gens.int(-2, 2)))),
  gens.iso(gens.int(0, 99), {
    to: (n) => `#${n}`,
    from: (s) => Number(s.slice(1)),
    contains: (value): value is string => typeof value === "string" && /^#\d{1,2}$/.test(value),
  }),
];

describe("built-in generators", () => {
  for (const generator of BUILT_INS) {
    it(`keep their laws: ${generator.name}`, async () => {
      await verify(generator, { tests: 300, maxSize: 30 });
    });
  }

  it("keep their laws for a recursive generator", async () => {
    await verify(tree, { tests: 300, maxSize: 6 });
  });

  it("grow arrays with the size, up to the maximum length", () => {
    const lengths = (size: number, max?: number) =>
      Array.from(
        { length: 200 },
        (_, i) =>
          gens.array(gens.bool, max === undefined ? {} : { max }).draw(Source.of(3, i), size)
            .length,
      );
    expect(Math.max(...lengths(0))).toBe(0);
    expect(Math.max(...lengths(10))).toBe(10);
    expect(Math.max(...lengths(50, 4))).toBe(4);
  });

  it("shrink an integer toward the value nearest zero, most aggressive first", () => {
    expect([...gens.int(-50, 50).shrink(40)]).toEqual([0, 20, 30, 35, 38, 39]);
    expect([...gens.int(10, 50).shrink(40)]).toEqual([10, 25, 33, 37, 39]);
    expect([...gens.int(-50, 50).shrink(0)]).toEqual([]);
  });

  it("shrink an array by removing elements before shrinking one", () => {
    const candidates = [...gens.array(gens.int(0, 9)).shrink([5, 6])];
    expect(candidates.slice(0, 3)).toEqual([[], [6], [5]]);
    expect(candidates).toContainEqual([0, 6]);
  });

  it("mutate an array by inserting anywhere, after the last element too", () => {
    const grown = Array.from({ length: 200 }, (_, i) =>
      gens.array(gens.int(7, 7)).mutate([1, 2], Source.of(1, i), 10),
    ).filter((values) => values.length === 3);
    expect(grown).toContainEqual([7, 1, 2]);
    expect(grown).toContainEqual([1, 7, 2]);
    expect(grown).toContainEqual([1, 2, 7]);
  });

  it("refuse arguments they cannot honour", () => {
    expect(() => gens.int(2, 1)).toThrow("scree: int needs safe integers");
    expect(() => gens.array(gens.bool, { min: 3, max: 2 })).toThrow("scree: array needs");
    expect(() => gens.elements()).toThrow("scree: elements needs");
    expect(() => gens.frequency([0, gens.bool])).toThrow("scree: bool has weight 0");
  });
});

describe("verify", () => {
  it("names the law a broken shrinker breaks", async () => {
    const broken = gen({
      name: "evens",
      draw: (source) => source.int(0, 50) * 2,
      shrink: (value) => (value > 0 ? [value - 1] : []),
      contains: (value): value is number => typeof value === "number" && value % 2 === 0,
      size: (value) => value,
    });
    const error = await verify(broken, { tests: 200 }).catch((caught: unknown) => caught);
    expect(String(error)).toContain("law broken: a shrink candidate is in support");
  });

  it("finds a generator whose values leave its support", async () => {
    const report = await explore(
      "explore leaks",
      gens.int(0, 0),
      async () => {
        await verify(
          gen({
            name: "leaky",
            draw: (source) => source.int(0, 10),
            contains: (v): v is number => v === 0,
          }),
        );
      },
      { tests: 1, regressions: false },
    );
    expect(report.failures[0]?.message).toContain("law broken: a drawn value is in support");
  });
});
