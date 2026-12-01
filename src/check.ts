import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import { active, measure, record, sites } from "./coverage.ts";
import type { Gen } from "./gen.ts";
import { randomSeed, Source } from "./source.ts";

export type Property<A> = (value: A) => boolean | void | Promise<boolean | void>;

export interface Config {
  // Passing cases to run.
  readonly tests?: number;
  readonly seed?: number;
  // The largest size a case is drawn at; case i is drawn at min(i, maxSize).
  readonly maxSize?: number;
  // Shrink candidates to try per failure.
  readonly maxShrinks?: number;
  // Give up once discards exceed this many per requested test.
  readonly maxDiscardRatio?: number;
  // Distinct failures to collect before stopping.
  readonly failures?: number;
  // Stop drawing new cases after this long.
  readonly budgetMs?: number;
  // Where failures are remembered, or false for nowhere.
  readonly regressions?: string | false;
  // "seed:iteration", or "seed:i/j/k" for a mutant: run only that case.
  readonly replay?: string;
  // Inputs kept to mutate once a property calls target(); 0 turns search off.
  readonly poolSize?: number;
  // Under an instrumenting host (scree/bun), keep and mutate inputs that reach code no earlier
  // case did. On by default whenever the host is active.
  readonly coverage?: boolean;
}

export interface Failure<A> {
  readonly signature: string;
  readonly message: string;
  readonly replay: string;
  readonly iteration: number;
  readonly size: number;
  readonly original: A;
  readonly counterexample: A;
  readonly shrinks: { readonly accepted: number; readonly tried: number; readonly ms: number };
  readonly remembered: boolean;
}

export interface Report<A> {
  readonly name: string;
  readonly status: "passed" | "failed" | "gave up";
  readonly seed: number;
  readonly tests: number;
  readonly discarded: number;
  readonly ms: number;
  readonly failures: ReadonlyArray<Failure<A>>;
  readonly regressions: {
    readonly file: string | undefined;
    readonly replayed: number;
    readonly failing: number;
    readonly stale: number;
  };
  // The highest score a passing case reached through target(), when the property called it.
  readonly target:
    { readonly score: number; readonly replay: string; readonly value: A } | undefined;
  readonly mutants: number;
  // Sites this run's cases reached, and how many cases reached one no earlier case had, when an
  // instrumenting host is active.
  readonly coverage:
    { readonly sites: number; readonly reached: number; readonly discoveries: number } | undefined;
}

export class ScreeFailure extends Error {
  readonly report: Report<unknown>;
  constructor(report: Report<unknown>) {
    super(format(report));
    this.name = "ScreeFailure";
    this.report = report;
  }
}

class Discard extends Error {
  constructor() {
    super("scree: case discarded by assume()");
  }
}

interface Store {
  signature?: string;
  score?: number;
}

const scope = new AsyncLocalStorage<Store>();

// Skips the current case: it counts as discarded, not passed.
export function assume(condition: boolean): asserts condition {
  if (!condition) throw new Discard();
}

// Names the current case's failure, so that one assertion with many causes reports each cause as
// a failure of its own.
export function signature(name: string): void {
  const store = scope.getStore();
  if (store === undefined) throw new Error("scree: signature() called outside a property");
  store.signature = name;
}

// Scores the current case, higher being better. Once a property scores its cases, scree keeps the
// best inputs and spends half its cases on mutants of them, so the search climbs toward the score.
export function target(score: number): void {
  const store = scope.getStore();
  if (store === undefined) throw new Error("scree: target() called outside a property");
  if (!Number.isFinite(score))
    throw new RangeError(`scree: target() needs a finite score, got ${score}`);
  store.score = Math.max(store.score ?? Number.NEGATIVE_INFINITY, score);
}

// Runs the property, throws a ScreeFailure when it fails, and returns the report when it passes.
export async function check<A>(
  name: string,
  gen: Gen<A>,
  property: Property<A>,
  config: Config = {},
): Promise<Report<A>> {
  const report = await explore(name, gen, property, config);
  if (report.status !== "passed") throw new ScreeFailure(report as Report<unknown>);
  return report;
}

// Runs the property and returns the report, whatever the outcome.
export async function explore<A>(
  name: string,
  gen: Gen<A>,
  property: Property<A>,
  config: Config = {},
): Promise<Report<A>> {
  const settings = resolve(config);
  const started = performance.now();
  const seed = settings.seed ?? randomSeed();
  const file =
    settings.regressions === false
      ? undefined
      : join(settings.regressions, `${name.replace(/[^\w.-]+/g, "-")}.jsonl`);
  const fingerprint = fingerprintOf(gen, settings.maxSize);
  const failures: Array<Failure<A>> = [];
  const seen = new Set<string>();
  const regressions = { file, replayed: 0, failing: 0, stale: 0 };
  let passed = 0;
  let discarded = 0;

  let best: Report<A>["target"];
  let mutants = 0;
  let discovered = 0;
  const covered = settings.coverage && active();
  const hits = new Set<number>();

  const fail = async (at: Case, outcome: Failed, remembered: boolean) => {
    const iteration = at.path.at(-1)!;
    const size = Math.min(iteration, at.maxSize);
    const original = materialize(gen, at);
    const shrunk = await shrink(gen, property, original, outcome, settings.maxShrinks);
    const failure: Failure<A> = {
      signature: outcome.signature,
      message: shrunk.outcome.message,
      replay: replayOf(at),
      iteration,
      size,
      original,
      counterexample: shrunk.value,
      shrinks: shrunk.stats,
      remembered,
    };
    seen.add(outcome.signature);
    failures.push(failure);
    if (file !== undefined && !remembered) remember(file, failure, fingerprint, at.maxSize);
  };

  if (settings.replay !== undefined) {
    const at = { ...parseReplay(settings.replay), maxSize: settings.maxSize };
    const outcome = await runCase(property, materialize(gen, at));
    if (outcome.kind === "failed") await fail(at, outcome, true);
    return finish("passed");
  }

  if (file !== undefined) {
    for (const entry of recall(file)) {
      regressions.replayed++;
      if (entry.fingerprint !== fingerprint) regressions.stale++;
      const at = { ...parseReplay(entry.replay), maxSize: entry.maxSize };
      const outcome = await runCase(property, materialize(gen, at));
      if (outcome.kind !== "failed") continue;
      regressions.failing++;
      if (!seen.has(outcome.signature)) await fail(at, outcome, true);
      if (failures.length >= settings.failures) return finish("passed");
    }
  }

  const pool: Array<{ readonly path: ReadonlyArray<number>; readonly value: A; score: number }> =
    [];
  // Inputs that reached new code, oldest dropped first; each stays a parent whatever it scored.
  const discoveries: Array<{ readonly path: ReadonlyArray<number>; readonly value: A }> = [];
  // Choosing between a fresh draw and a mutant uses a source of its own, so each case's value
  // still comes only from Source.of(seed, iteration) and replays from its path alone.
  const choices = Source.of(seed ^ 0x6d757461, 0);
  for (let iteration = 0; passed < settings.tests; iteration++) {
    if (settings.budgetMs !== undefined && performance.now() - started > settings.budgetMs) break;
    const size = Math.min(iteration, settings.maxSize);
    const source = Source.of(seed, iteration);
    const parents = discoveries.length === 0 ? pool : [...pool, ...discoveries];
    // Half the cases mutate. The newest discovery gets half of those: it sits on the frontier of
    // what has been reached, where one more step is most likely to reach something new.
    const parent =
      parents.length === 0 || choices.bool()
        ? undefined
        : discoveries.length > 0 && choices.bool()
          ? discoveries.at(-1)
          : choices.pick(parents);
    const path = parent === undefined ? [iteration] : [...parent.path, iteration];
    const value =
      parent === undefined ? gen.draw(source, size) : gen.mutate(parent.value, source, size);
    if (parent !== undefined) mutants++;
    let outcome: Outcome;
    if (covered) {
      const measured = await measure(() => runCase(property, value));
      outcome = measured.value;
      // New to this run, not to the process: an earlier property reaching a site doesn't make
      // this one's input that reaches it any less of a find.
      const before = hits.size;
      for (const index of measured.hit) hits.add(index);
      if (outcome.kind === "passed" && hits.size > before) {
        discoveries.push({ path, value });
        if (discoveries.length > settings.poolSize * 4) discoveries.shift();
        discovered++;
      }
    } else outcome = await runCase(property, value);
    if (outcome.kind === "passed") {
      passed++;
      if (outcome.score !== undefined) {
        if (best === undefined || outcome.score > best.score) {
          best = { score: outcome.score, replay: replayOf({ seed, path }), value };
        }
        keep(pool, { path, value, score: outcome.score }, settings.poolSize);
      }
    } else if (outcome.kind === "discarded") {
      discarded++;
      if (discarded > settings.tests * settings.maxDiscardRatio) return finish("gave up");
    } else if (!seen.has(outcome.signature)) {
      await fail({ seed, path, maxSize: settings.maxSize }, outcome, false);
      if (failures.length >= settings.failures) break;
    }
  }
  return finish("passed");

  function finish(status: "passed" | "gave up"): Report<A> {
    const report: Report<A> = {
      name,
      status: failures.length > 0 ? "failed" : status,
      seed,
      tests: passed,
      discarded,
      ms: Math.round(performance.now() - started),
      failures,
      regressions,
      target: best,
      mutants,
      coverage: covered
        ? { sites: sites(), reached: hits.size, discoveries: discovered }
        : undefined,
    };
    record({
      name,
      status: report.status,
      seed,
      tests: passed,
      discarded,
      mutants,
      ms: report.ms,
      reached: report.coverage?.reached,
      failures: failures.map((one) => ({
        message: one.message,
        replay: one.replay,
        counterexample: show(one.counterexample),
      })),
    });
    return report;
  }
}

// A case is the seed plus its lineage: a fresh draw at the first iteration, then one mutation per
// later iteration, each from that iteration's own source.
interface Case {
  readonly seed: number;
  readonly path: ReadonlyArray<number>;
  readonly maxSize: number;
}

function materialize<A>(gen: Gen<A>, at: Case): A {
  const [first, ...rest] = at.path;
  let value = gen.draw(Source.of(at.seed, first!), Math.min(first!, at.maxSize));
  for (const iteration of rest) {
    value = gen.mutate(value, Source.of(at.seed, iteration), Math.min(iteration, at.maxSize));
  }
  return value;
}

function replayOf(at: { readonly seed: number; readonly path: ReadonlyArray<number> }): string {
  return `${at.seed}:${at.path.join("/")}`;
}

// The pool holds the highest-scoring inputs; a newcomer replaces the lowest only by beating it.
function keep<A>(
  pool: Array<{ readonly path: ReadonlyArray<number>; readonly value: A; score: number }>,
  entry: { readonly path: ReadonlyArray<number>; readonly value: A; score: number },
  capacity: number,
): void {
  if (capacity === 0) return;
  if (pool.length < capacity) {
    pool.push(entry);
    return;
  }
  let lowest = 0;
  for (let i = 1; i < pool.length; i++) if (pool[i]!.score < pool[lowest]!.score) lowest = i;
  if (entry.score > pool[lowest]!.score) pool[lowest] = entry;
}

type Outcome =
  | { readonly kind: "passed"; readonly score: number | undefined }
  | { readonly kind: "discarded" }
  | Failed;
interface Failed {
  readonly kind: "failed";
  readonly signature: string;
  readonly message: string;
}

async function runCase<A>(property: Property<A>, value: A): Promise<Outcome> {
  const store: Store = {};
  try {
    const result = await scope.run(store, () => property(value));
    if (result === false) {
      return {
        kind: "failed",
        signature: store.signature ?? "returned false",
        message: "returned false",
      };
    }
    return { kind: "passed", score: store.score };
  } catch (error) {
    if (error instanceof Discard) return { kind: "discarded" };
    return {
      kind: "failed",
      signature: store.signature ?? signatureOf(error),
      message: error instanceof Error ? `${error.name}: ${error.message}` : `threw ${show(error)}`,
    };
  }
}

// Greedy: take the first candidate that is in support and fails the same way, then start over
// from it. A candidate outside support is skipped, never tested.
async function shrink<A>(
  gen: Gen<A>,
  property: Property<A>,
  original: A,
  first: Failed,
  budget: number,
): Promise<{ value: A; outcome: Failed; stats: Failure<A>["shrinks"] }> {
  const started = performance.now();
  let value = original;
  let outcome = first;
  let accepted = 0;
  let tried = 0;
  let progress = true;
  while (progress && tried < budget) {
    progress = false;
    for (const candidate of gen.shrink(value)) {
      if (tried >= budget) break;
      if (!gen.contains(candidate)) continue;
      tried++;
      const result = await runCase(property, candidate);
      if (result.kind === "failed" && result.signature === first.signature) {
        value = candidate;
        outcome = result;
        accepted++;
        progress = true;
        break;
      }
    }
  }
  return {
    value,
    outcome,
    stats: { accepted, tried, ms: Math.round(performance.now() - started) },
  };
}

const SRC = dirname(fileURLToPath(import.meta.url));

// Where the error was thrown, as the first stack frame outside scree.
function signatureOf(error: unknown): string {
  const kind = error instanceof Error ? error.name : typeof error;
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  for (const line of stack.split("\n").slice(1)) {
    const match = /\(?((?:file:\/\/)?[^\s()]+):(\d+):\d+\)?$/.exec(line.trim());
    if (match === null) continue;
    const path = match[1]!.startsWith("file://") ? fileURLToPath(match[1]!) : match[1]!;
    if (path.startsWith(SRC) || path.includes("/node_modules/")) continue;
    return `${kind} at ${relative(process.cwd(), path)}:${match[2]}`;
  }
  return kind;
}

interface Settings {
  readonly tests: number;
  readonly seed: number | undefined;
  readonly maxSize: number;
  readonly maxShrinks: number;
  readonly maxDiscardRatio: number;
  readonly failures: number;
  readonly budgetMs: number | undefined;
  readonly regressions: string | false;
  readonly replay: string | undefined;
  readonly poolSize: number;
  readonly coverage: boolean;
}

// SCREE_* variables win over the code, so a run can be widened or replayed without an edit.
function resolve(config: Config): Settings {
  const env = process.env;
  const count = (key: string, fallback: number | undefined): number | undefined => {
    const raw = env[key];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`scree: ${key} must be a whole number, got ${JSON.stringify(raw)}`);
    }
    return value;
  };
  const regressions = env.SCREE_REGRESSIONS;
  return {
    tests: count("SCREE_TESTS", config.tests) ?? 100,
    seed: count("SCREE_SEED", config.seed),
    maxSize: count("SCREE_MAX_SIZE", config.maxSize) ?? 100,
    maxShrinks: count("SCREE_MAX_SHRINKS", config.maxShrinks) ?? 1000,
    maxDiscardRatio: config.maxDiscardRatio ?? 10,
    failures: count("SCREE_FAILURES", config.failures) ?? 1,
    budgetMs: count("SCREE_BUDGET_MS", config.budgetMs),
    regressions:
      regressions === "off"
        ? false
        : regressions !== undefined && regressions !== ""
          ? regressions
          : (config.regressions ?? ".scree/regressions"),
    replay: env.SCREE_REPLAY || config.replay,
    poolSize: count("SCREE_POOL_SIZE", config.poolSize) ?? 16,
    coverage: env.SCREE_COVERAGE === "off" ? false : (config.coverage ?? true),
  };
}

function parseReplay(text: string): { seed: number; path: ReadonlyArray<number> } {
  const match = /^(\d+):(\d+(?:\/\d+)*)$/.exec(text.trim());
  if (match === null) {
    throw new Error(
      `scree: a replay is "seed:iteration" or "seed:i/j/k", got ${JSON.stringify(text)}`,
    );
  }
  return { seed: Number(match[1]), path: match[2]!.split("/").map(Number) };
}

interface Entry {
  readonly replay: string;
  readonly signature: string;
  readonly fingerprint: string;
  readonly maxSize: number;
  readonly counterexample: string;
  readonly at: string;
}

function recall(file: string): Array<Entry> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      try {
        return JSON.parse(line) as Entry;
      } catch (error) {
        throw new Error(`scree: ${file}:${i + 1} is not a JSON line`, { cause: error });
      }
    });
}

function remember<A>(
  file: string,
  failure: Failure<A>,
  fingerprint: string,
  maxSize: number,
): void {
  const entry: Entry = {
    replay: failure.replay,
    signature: failure.signature,
    fingerprint,
    maxSize,
    counterexample: show(failure.counterexample),
    at: new Date().toISOString(),
  };
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

// What a generator draws from fixed seeds: when it changes, a remembered replay may no longer
// reach the input it once did.
function fingerprintOf<A>(gen: Gen<A>, maxSize: number): string {
  const draws = [0, 3, 10, maxSize].map((size, i) => show(gen.draw(Source.of(0x5c4ee, i), size)));
  let hash = 0x811c9dc5;
  for (const char of `${gen.name}|${draws.join("|")}`) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function show(value: unknown): string {
  return inspect(value, {
    depth: 8,
    breakLength: Number.POSITIVE_INFINITY,
    maxArrayLength: 64,
    maxStringLength: 256,
  });
}

export function format(report: Report<unknown>): string {
  const lines: Array<string> = [];
  const outcome =
    report.status === "failed"
      ? `FAILED, ${report.failures.length} distinct failure${report.failures.length === 1 ? "" : "s"}`
      : report.status === "gave up"
        ? `GAVE UP after ${report.discarded} discarded cases`
        : "passed";
  lines.push(`scree: ${report.name}: ${outcome}`);
  for (const failure of report.failures) {
    lines.push(
      `  ${failure.signature === failure.message ? failure.message : `${failure.signature}: ${failure.message}`}`,
      `    counterexample: ${show(failure.counterexample)}`,
      `    original:       ${show(failure.original)} (size ${failure.size}, iteration ${failure.iteration})`,
      `    shrinking: ${failure.shrinks.accepted} of ${failure.shrinks.tried} candidates accepted in ${failure.shrinks.ms} ms`,
      `    reproduce: SCREE_REPLAY=${failure.replay}`,
    );
  }
  lines.push(
    `  after ${report.tests} passing tests (${report.discarded} discarded${report.mutants > 0 ? `, ${report.mutants} mutants` : ""}) in ${report.ms} ms, seed ${report.seed}`,
  );
  if (report.coverage !== undefined) {
    const { sites, reached, discoveries } = report.coverage;
    lines.push(
      `  coverage: reached ${reached} of ${sites} sites; ${discoveries} cases reached new ones`,
    );
  }
  if (report.target !== undefined) {
    lines.push(`  best target: ${report.target.score} at SCREE_REPLAY=${report.target.replay}`);
  }
  const { file, replayed, failing, stale } = report.regressions;
  if (replayed > 0) {
    lines.push(
      `  regressions: ${replayed} replayed, ${failing} still failing, ${stale} from a changed generator`,
    );
  }
  if (file !== undefined && report.failures.some((failure) => !failure.remembered)) {
    lines.push(`  remembered in ${file}`);
  }
  return lines.join("\n");
}
