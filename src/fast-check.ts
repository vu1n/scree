import fc from "fast-check";

import { gen, type Gen } from "./gen.ts";
import type { Source } from "./source.ts";

// fast-check shrinks a value through the context it was generated with, which a scree value
// doesn't carry; contexts and shrink depths are kept here, keyed by the value, for objects.
interface Seen {
  readonly context: unknown;
  readonly depth: number;
}

const DEPTH = 1 << 20;

// A scree generator over a fast-check arbitrary, drawing from scree's source so a case still
// replays from its seed. It shrinks the way the arbitrary does; a value counts as in support when
// scree drew it or the arbitrary can shrink it without context.
export function fromFastCheck<A>(arbitrary: fc.Arbitrary<A>, name = "fast-check"): Gen<A> {
  const seen = new WeakMap<object, Seen>();
  const note = (value: unknown, entry: Seen): void => {
    if (typeof value === "object" && value !== null) seen.set(value, entry);
  };
  const lookup = (value: unknown): Seen | undefined =>
    typeof value === "object" && value !== null ? seen.get(value) : undefined;
  const draw = (source: Source): A => {
    const generated = arbitrary.generate(new fc.Random(rng(source.clone())), undefined);
    source.u32();
    note(generated.value, { context: generated.context, depth: 0 });
    return generated.value;
  };
  return gen({
    name,
    draw,
    *shrink(value) {
      const entry = lookup(value);
      if (entry === undefined && !arbitrary.canShrinkWithoutContext(value)) return;
      for (const smaller of arbitrary.shrink(value, entry?.context)) {
        note(smaller.value, { context: smaller.context, depth: (entry?.depth ?? 0) + 1 });
        yield smaller.value;
      }
    },
    mutate: (_value, source) => draw(source),
    contains: (value): value is A =>
      lookup(value) !== undefined || arbitrary.canShrinkWithoutContext(value),
    size: (value) => {
      const entry = lookup(value);
      return entry === undefined ? primitiveSize(value) : DEPTH - entry.depth;
    },
  });
}

function primitiveSize(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.abs(value) : 0;
  if (typeof value === "string") return value.length;
  if (typeof value === "bigint") return Number(value < 0n ? -value : value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return 0;
}

// pure-rand's generator interface, over a scree source.
function rng(source: Source): {
  clone(): ReturnType<typeof rng>;
  next(): number;
  getState(): ReadonlyArray<number>;
} {
  return {
    clone: () => rng(source.clone()),
    next: () => source.u32() - 0x80000000,
    getState: () => source.state(),
  };
}
