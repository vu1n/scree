import { Schema } from "effect";

import { extend, gens } from "../../src/index.ts";

export const growing = extend(gens.int(0, 9), {
  *shrink(value) {
    yield value + 1;
  },
});

export const Unsatisfiable = Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(2));
