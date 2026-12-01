import type { SchemaOptions } from "../../src/effect.ts";

export default {
  repairs: { Pair: (pair: { low: number; high: number }) => ({ ...pair, high: pair.low }) },
} satisfies SchemaOptions;
