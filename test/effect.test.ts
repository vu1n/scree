import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";

import { assume, explore, gens, Source, verify, type Gen } from "../src/index.ts";
import { effectProperty, fromSchema } from "../src/effect.ts";

interface TreeNode {
  readonly key: number;
  readonly children: ReadonlyArray<TreeNode>;
}
const Tree: Schema.Codec<TreeNode> = Schema.Struct({
  key: Schema.Number.check(Schema.isInt()),
  children: Schema.Array(Schema.suspend((): Schema.Codec<TreeNode> => Tree)),
});
type ListNode = { readonly head: number; readonly tail: ListNode } | null;
const List: Schema.Codec<ListNode> = Schema.Union([
  Schema.Null,
  Schema.Struct({ head: Schema.Number, tail: Schema.suspend((): Schema.Codec<ListNode> => List) }),
]);

const SCHEMAS: ReadonlyArray<readonly [string, Schema.Top]> = [
  ["String", Schema.String],
  ["Number", Schema.Number],
  ["Boolean", Schema.Boolean],
  ["BigInt", Schema.BigInt],
  ["Date", Schema.Date],
  ["Json", Schema.Json],
  ["Literals", Schema.Literals(["a", "b", 3])],
  [
    "bounded int",
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 5 })),
  ],
  ["short string", Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(4))],
  [
    "two patterns and a length",
    Schema.String.check(
      Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,31}$/u),
      Schema.isPattern(/[0-9]/u),
      Schema.isMaxLength(8),
    ),
  ],
  ["NonEmptyArray", Schema.NonEmptyArray(Schema.String)],
  ["Tuple", Schema.Tuple([Schema.String, Schema.Number])],
  ["Record", Schema.Record(Schema.String, Schema.Number)],
  [
    "Struct with optional keys",
    Schema.Struct({
      id: Schema.String,
      count: Schema.optional(Schema.Number),
      done: Schema.optionalKey(Schema.Boolean),
    }),
  ],
  [
    "tagged union",
    Schema.Union([
      Schema.Struct({
        verb: Schema.Literal("say"),
        text: Schema.String.check(Schema.isMaxLength(10)),
      }),
      Schema.Struct({ verb: Schema.Literal("stop"), worker_id: Schema.String }),
    ]),
  ],
  ["recursive through an array", Tree],
  ["recursive through a union", List],
];

describe("fromSchema", () => {
  for (const [name, schema] of SCHEMAS) {
    it(`derives a generator that keeps its laws: ${name}`, async () => {
      await verify(fromSchema(schema) as Gen<unknown>, { tests: 300, maxSize: 20 });
    });
  }

  it("draws only values the schema accepts, checks included", () => {
    const Item = Schema.Struct({
      n: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 3 })),
    });
    const generator = fromSchema(Item);
    for (let i = 0; i < 200; i++) {
      expect(Schema.is(Item)(generator.draw(Source.of(1, i), 10))).toBe(true);
    }
  });

  it("stops a recursive schema from growing at size zero", () => {
    expect(fromSchema(List).draw(Source.of(1, 0), 0)).toBeNull();
  });

  it("repairs drawn values to satisfy a cross-field rule, and keeps the generator laws", async () => {
    const Span = Schema.Struct({ from: Schema.Int, to: Schema.Int })
      .check(Schema.makeFilter((span) => span.from === span.to || "from and to differ"))
      .annotate({ identifier: "Span" });
    const repaired = fromSchema(Schema.Array(Span), {
      repairs: { Span: (span: { from: number; to: number }) => ({ ...span, to: span.from }) },
    });
    await verify(repaired, { tests: 200, maxSize: 20, seed: 4 });
    expect(() => fromSchema(Span).draw(Source.of(1, 0), 5)).toThrow(
      "scree: Span: no value in 100 draws passed its checks",
    );
  });

  it("takes a generator from overrides by identifier", () => {
    const RoomId = Schema.String.check(Schema.isPattern(/^room_[a-z]{3}$/)).annotate({
      identifier: "RoomId",
    });
    const generator = fromSchema(Schema.Struct({ room: RoomId }), {
      overrides: { RoomId: gens.elements("room_abc", "room_xyz") },
    });
    expect(generator.draw(Source.of(1, 0), 5).room).toMatch(/^room_[a-z]{3}$/);
  });

  it("says which schema it cannot draw for", () => {
    const narrow = fromSchema(
      Schema.String.check(Schema.isPattern(/^[a-z]{3}$/), Schema.isMinLength(4)).annotate({
        identifier: "Short",
      }),
    );
    expect(() => narrow.draw(Source.of(1, 0), 5)).toThrow(
      "scree: Short: no value in 100 draws passed its checks",
    );
    expect(() => fromSchema(Schema.Never).draw(Source.of(1, 0), 5)).toThrow(
      "scree: <root>: Never has no values",
    );
    expect(() =>
      fromSchema(Schema.TemplateLiteral(["a", Schema.String])).draw(Source.of(1, 0), 5),
    ).toThrow("scree: <root>: template literals have no generator yet");
  });

  it("shrinks a failing struct to its smallest form", async () => {
    const Order = Schema.Struct({
      sku: Schema.String,
      quantity: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
      note: Schema.optionalKey(Schema.String),
    });
    const report = await explore(
      "orders under 10",
      fromSchema(Order),
      (order) => order.quantity < 10,
      {
        regressions: false,
        seed: 3,
      },
    );
    expect(report.failures[0]!.counterexample).toEqual({ sku: "", quantity: 10 });
  });
});

describe("effectProperty", () => {
  it("passes when the Effect succeeds", async () => {
    const report = await explore(
      "effect passes",
      gens.int(0, 9),
      effectProperty((n) => Effect.succeed(n < 10)),
      { regressions: false },
    );
    expect(report.status).toBe("passed");
  });

  it("fails with the error the Effect fails with, and shrinks", async () => {
    const report = await explore(
      "effect fails",
      gens.int(0, 100),
      effectProperty((n) => (n > 40 ? Effect.fail(new RangeError(`too big: ${n}`)) : Effect.void)),
      { regressions: false, seed: 1 },
    );
    expect(report.failures[0]).toMatchObject({
      counterexample: 41,
      message: "RangeError: too big: 41",
    });
    expect(report.failures[0]!.signature).toMatch(/^RangeError at test\/effect\.test\.ts:\d+$/);
  });

  it("discards a case that fails an assumption inside the Effect", async () => {
    const report = await explore(
      "effect assumes",
      gens.int(0, 9),
      effectProperty((n) => Effect.sync(() => assume(n % 2 === 0))),
      { regressions: false },
    );
    expect(report.status).toBe("passed");
    expect(report.discarded).toBeGreaterThan(0);
  });
});
