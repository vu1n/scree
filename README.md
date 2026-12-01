# scree

Property-based testing for TypeScript, built for coding agents. Agents write the generators,
shrinkers and mutators, and scree verifies them. Every failure replays exactly from its seed, and
coverage measured per test case shows the agent where to aim the next generator.

The work is in progress: the engine, search and per-case coverage under bun, Node and vitest have
landed.

## A property

```ts
import { check, gens } from "scree";

await check("reversing twice is the identity", gens.array(gens.int(0, 100)), (xs) =>
  Bun.deepEquals(xs.toReversed().toReversed(), xs),
);
```

A failure throws a `ScreeFailure` whose message has everything needed to act on it (this one is
`xs.every((x) => x < 50)`):

```text
scree: all below 50: FAILED, 1 distinct failure
  returned false
    counterexample: [ 50 ]
    original:       [ 89, 34, 6 ] (size 3, iteration 3)
    shrinking: 5 of 28 candidates accepted in 1 ms
    reproduce: SCREE_REPLAY=2869127013:3
  after 3 passing tests (0 discarded) in 7 ms, seed 2869127013
  remembered in .scree/regressions/all-below-50.jsonl
```

- **Generators own their hooks.** A `Gen` draws, shrinks, mutates, says which values it could
  produce (`contains`) and measures them (`size`). `verify(gen)` checks those hooks against each
  other: every value in support, every shrink candidate in support and strictly smaller, mutants in
  support. The built-ins are tested with it.
- **Every failure replays.** A case is a pure function of `seed:iteration`, so
  `SCREE_REPLAY=seed:iteration` regenerates it and the same shrink path, with no search. Failures go
  to `.scree/regressions/<property>.jsonl` and run first next time, flagged when the generator has
  changed since.
- **Settings come from the code or the environment, and the environment wins**: `SCREE_TESTS`,
  `SCREE_SEED`, `SCREE_MAX_SIZE`, `SCREE_MAX_SHRINKS`, `SCREE_FAILURES` (keep going until this many
  distinct failures), `SCREE_BUDGET_MS`, `SCREE_REGRESSIONS` (a directory, or `off`).
- **Failures are told apart by where they were thrown**, or by `signature("name")` inside the
  property. `assume(condition)` discards a case.

## Search

A property that calls `target(score)` turns on search. scree keeps the 16 best-scoring inputs
(`poolSize`) and spends half its cases mutating them, so it climbs toward inputs that random draws
rarely reach. A mutant replays from its lineage, `SCREE_REPLAY=seed:i/j/k`: a draw at iteration `i`,
then one mutation each at `j` and `k`, from their own sources.

```ts
await check("ten ascending", gens.array(gens.int(0, 1000)), (xs) => {
  target(sortedPrefix(xs));
  return sortedPrefix(xs) < 10;
});
```

With search off (`poolSize: 0`), seed 1 never gets past a sorted prefix of 8 in 2000 cases. With
search on, it reaches 10 by case 1236.

## Effect and fast-check

`scree/effect` derives a generator from an Effect Schema. Its support predicate is `Schema.is`, so
drawn values, shrink candidates and mutants all pass the schema, checks included. `minLength`,
`maxLength`, `isInt`, `isBetween` and similar checks bound what is drawn, and `isPattern` draws from
the pattern's structure (`gens.regex`). A check scree can't draw for fails loudly with the schema's
identifier; give that identifier a generator in `overrides`. `effectProperty` turns a property
written as an Effect into one scree runs.

```ts
import { fromSchema, effectProperty } from "scree/effect";

await check("orders round-trip", fromSchema(Order, { overrides: { Sku: skus } }), (order) =>
  Bun.deepEquals(decode(encode(order)), order),
);
```

`scree/fast-check` wraps a fast-check arbitrary. It draws from scree's seeded source, so a case
still replays from `seed:iteration`, and it shrinks the way fast-check does. An existing fast-check
model can move to scree without rewriting its arbitraries.

## scree check

`scree check` verifies every generator and every Effect Schema that the modules in `scree.json`
export. For each one it checks that drawn values, shrink candidates and mutants stay in support, and
that shrinking ends.

```json
{ "modules": ["src/schemas.ts"], "overrides": "test/scree.ts", "tests": 50, "maxSize": 20 }
```

It exits 1 when a law breaks and 2 when scree can't draw for a subject; `--json` prints one outcome
per subject. A schema whose filter relates two fields, such as outcomes listed in item order, is
rarely satisfied by drawing each field on its own. The `overrides` module default-exports
`fromSchema`'s options, where `repairs` maps the schema's identifier to a function that fixes a
drawn value:

```ts
export default {
  repairs: { Span: (span) => ({ ...span, to: span.from }) },
} satisfies SchemaOptions;
```

A repair runs on every draw, mutant and shrink candidate, and a candidate it makes no smaller is
dropped.

## Coverage per case

Preload scree and name the files to instrument with a regular expression over their absolute paths:

```sh
SCREE_INCLUDE='/src/.*\.ts$' SCREE_REPORT=coverage.json SCREE_HTML=coverage.html bun test --preload scree/bun
```

Under the preload, `check` also keeps every input that reached a site no earlier case did and
mutates it, the newest most often, so a run walks deeper into the code instead of redrawing near its
entry. The report says how far it got (`coverage: reached 9 of 9 sites; 4 cases reached new ones`).
`coverage: false` or `SCREE_COVERAGE=off` turns this off.

Inside a test, `measure(run)` runs one case with fresh counters and returns the sites it reached
(`hit`) and the ones no earlier case reached (`novel`). `report()` lists every site never reached,
with its file, line and label (`grade: if, then`). `SCREE_HTML` writes the instrumented sources as
one page, worst-covered file first, with each unreached line marked and its labels on hover.
Instrumenting adds no line breaks, so stack traces keep their line numbers.

Under Node, `node --import scree/node` does the same with the same variables. For vitest, add the
Vite plugin; each instrumented module registers its sites in the worker that runs it, so `check`
there searches by coverage too:

```ts
import { scree } from "scree/vite";

export default { plugins: [scree({ include: /\/src\/.*\.ts$/ })] };
```

Node won't strip types from files under `node_modules`, so until scree ships built JavaScript the
Node host runs only from a checkout of scree.

## Hunting

`scree guide` prints the playbook for an agent hunting bugs: the oracles, strongest first, the rules
(never weaken a property, generators valid by construction, no fix without a failing test), the loop
and the triage table. Two commands drive the loop from coverage reports:

- `scree gaps run.json` lists the functions a run left least covered, with their unreached branches,
  and each property's tests, discards and failures.
- `scree gain baseline.json run.json` lists the branches the run reached that the baseline didn't,
  and exits 0 only when it gained more than it lost. That makes it a reward for `pillbox dispatch`:
  k workers each change a generator, and the one that reaches the most new code wins.

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.
