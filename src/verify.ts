import { check, show, type Report } from "./check.ts";
import type { Gen } from "./gen.ts";
import { int, tuple } from "./gens.ts";
import { Source } from "./source.ts";

export interface VerifyConfig {
  readonly tests?: number;
  readonly maxSize?: number;
  readonly seed?: number;
}

// Checks a generator's hooks against each other over many draws: every value is in support, the
// first 64 shrink candidates are in support and strictly smaller, the chain of first candidates
// ends, and mutants stay in support. Throws a ScreeFailure naming the law and the draw that broke it.
export async function verify<A>(
  gen: Gen<A>,
  config: VerifyConfig = {},
): Promise<Report<readonly [number, number]>> {
  const maxSize = config.maxSize ?? 100;
  const draws = tuple(int(0, 0xffffffff), int(0, maxSize));
  return check(
    `verify ${gen.name}`,
    draws,
    ([seed, size]) => {
      const source = Source.of(seed, 0);
      const value = gen.draw(source, size);
      law(gen.contains(value), "a drawn value is in support", value);
      const measure = gen.size(value);
      law(Number.isFinite(measure) && measure >= 0, "size is finite and not negative", value);
      let tried = 0;
      for (const candidate of gen.shrink(value)) {
        if (++tried > 64) break;
        law(gen.contains(candidate), "a shrink candidate is in support", candidate);
        law(gen.size(candidate) < measure, "a shrink candidate is strictly smaller", candidate);
      }
      let current = value;
      for (let steps = 0; ; steps++) {
        const next = gen.shrink(current)[Symbol.iterator]().next();
        if (next.done === true) break;
        law(steps < 10_000, "the chain of first shrink candidates ends", current);
        current = next.value;
      }
      for (let i = 0; i < 4; i++) {
        law(gen.contains(gen.mutate(value, source, size)), "a mutant is in support", value);
      }
    },
    {
      tests: config.tests ?? 1000,
      maxSize,
      regressions: false,
      ...(config.seed === undefined ? {} : { seed: config.seed }),
    },
  );
}

function law(holds: boolean, name: string, value: unknown): void {
  if (!holds) throw new Error(`law broken: ${name}: ${show(value)}`);
}
