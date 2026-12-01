# Agent notes

scree is property-based testing for TypeScript, built for coding agents. It lands in phases, one PR
each, and the code is the authority on what it does.

## Layout

- `src/source.ts`: the seeded random source. A case is a pure function of its seed and lineage of
  iterations.
- `src/gen.ts`: the `Gen` contract (draw, shrink, mutate, contains, size) and `gen()`/`extend()`.
- `src/gens.ts`: the built-in generators and combinators.
- `src/regex.ts`: `gens.regex`, strings drawn from a RegExp's structure.
- `src/check.ts`: `check`/`explore`, search (`target` and the mutant pool), shrinking, replay, the
  regressions file, and the report.
- `src/effect.ts` (`scree/effect`): generators from Effect Schemas, and properties written as
  Effects.
- `src/fast-check.ts` (`scree/fast-check`): a fast-check arbitrary as a scree generator.
- `src/verify.ts`: checks a generator's hooks against each other; built-ins are tested with it.
- `src/cli.ts`: the `scree` command. `check` runs `verify` on every generator and Effect Schema that
  the modules named in `scree.json` export; `gaps` and `gain` read coverage reports; `guide` prints
  `src/guide.md`.
- `src/guide.md`: the playbook an agent hunting bugs with scree reads first.
- `src/instrument.ts`: inserts a counter at every function entry and branch arm of one source file.
- `src/coverage.ts`: the process-wide counters, `measure()` for one case, the record of each
  property's run, `report()` (the JSON `scree gaps` and `gain` read) and `html()`.
- `src/html.ts`: renders coverage as one static page of the instrumented sources.
- `src/bun.ts`: the `bun test` preload that instruments files as they load.
- `src/node.ts` (`scree/node`): the same for Node, as an in-thread `registerHooks` load hook.
- `src/vite.ts` (`scree/vite`): a Vite plugin that instruments in Vite's process; each module
  registers its own sites in the vitest worker that runs it.
- `src/index.ts`: the public entrypoint. Anything not exported there is internal.
- `scripts/build.ts` (`bun run build`): the npm package in `dist/`, JavaScript and declarations
  with a package.json of their own; `npm pack ./dist` makes what a user installs. The root
  package.json keeps pointing at `src/` for bun and git installs.
- `test/`: what `bun test` runs. `fixtures/`: code that tests load in a child process under the
  preload, so it is never run directly.

## Working here

- Toolchain: `export PATH="$(scripts/setup-bun.sh):$PATH"`, then `bun install --frozen-lockfile`.
  `bun run check` is the gate CI runs (format, lint, typecheck, test).
- A rule the code must keep is a one-line comment where the code applies it. No comments that
  restate the code, and none in tests.
- Fail loud: errors start with `scree:` and name the file, setting or value at fault.
