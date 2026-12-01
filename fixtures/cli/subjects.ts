import { Schema } from "effect";

import { gens } from "../../src/index.ts";

export const digits = gens.array(gens.int(0, 9), { max: 5 });

export const Pair = Schema.Struct({ low: Schema.Number, high: Schema.Number })
  .check(
    Schema.makeFilter(
      (pair) => (pair.low <= pair.high && pair.high - pair.low <= 1) || "high not just above low",
    ),
  )
  .annotate({ identifier: "Pair" });

export const label = "not a generator";
