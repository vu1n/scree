import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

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
  // "seed:iteration": run only that case.
  readonly replay?: string;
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

const scope = new AsyncLocalStorage<{ signature?: string }>();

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

  const fail = async (
    at: { seed: number; iteration: number; maxSize: number },
    outcome: Failed,
    remembered: boolean,
  ) => {
    const size = Math.min(at.iteration, at.maxSize);
    const original = gen.draw(Source.of(at.seed, at.iteration), size);
    const shrunk = await shrink(gen, property, original, outcome, settings.maxShrinks);
    const failure: Failure<A> = {
      signature: outcome.signature,
      message: shrunk.outcome.message,
      replay: `${at.seed}:${at.iteration}`,
      iteration: at.iteration,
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
    const at = parseReplay(settings.replay);
    const value = gen.draw(
      Source.of(at.seed, at.iteration),
      Math.min(at.iteration, settings.maxSize),
    );
    const outcome = await runCase(property, value);
    if (outcome.kind === "failed") await fail({ ...at, maxSize: settings.maxSize }, outcome, true);
    return finish("passed");
  }

  if (file !== undefined) {
    for (const entry of recall(file)) {
      regressions.replayed++;
      if (entry.fingerprint !== fingerprint) regressions.stale++;
      const at = { ...parseReplay(entry.replay), maxSize: entry.maxSize };
      const value = gen.draw(Source.of(at.seed, at.iteration), Math.min(at.iteration, at.maxSize));
      const outcome = await runCase(property, value);
      if (outcome.kind !== "failed") continue;
      regressions.failing++;
      if (!seen.has(outcome.signature)) await fail(at, outcome, true);
      if (failures.length >= settings.failures) return finish("passed");
    }
  }

  for (let iteration = 0; passed < settings.tests; iteration++) {
    if (settings.budgetMs !== undefined && performance.now() - started > settings.budgetMs) break;
    const size = Math.min(iteration, settings.maxSize);
    const value = gen.draw(Source.of(seed, iteration), size);
    const outcome = await runCase(property, value);
    if (outcome.kind === "passed") passed++;
    else if (outcome.kind === "discarded") {
      discarded++;
      if (discarded > settings.tests * settings.maxDiscardRatio) return finish("gave up");
    } else if (!seen.has(outcome.signature)) {
      await fail({ seed, iteration, maxSize: settings.maxSize }, outcome, false);
      if (failures.length >= settings.failures) break;
    }
  }
  return finish("passed");

  function finish(status: "passed" | "gave up"): Report<A> {
    return {
      name,
      status: failures.length > 0 ? "failed" : status,
      seed,
      tests: passed,
      discarded,
      ms: Math.round(performance.now() - started),
      failures,
      regressions,
    };
  }
}

type Outcome = { readonly kind: "passed" } | { readonly kind: "discarded" } | Failed;
interface Failed {
  readonly kind: "failed";
  readonly signature: string;
  readonly message: string;
}

async function runCase<A>(property: Property<A>, value: A): Promise<Outcome> {
  const store: { signature?: string } = {};
  try {
    const result = await scope.run(store, () => property(value));
    if (result === false) {
      return {
        kind: "failed",
        signature: store.signature ?? "returned false",
        message: "returned false",
      };
    }
    return { kind: "passed" };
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
  };
}

function parseReplay(text: string): { seed: number; iteration: number } {
  const match = /^(\d+):(\d+)$/.exec(text.trim());
  if (match === null)
    throw new Error(`scree: a replay is "seed:iteration", got ${JSON.stringify(text)}`);
  return { seed: Number(match[1]), iteration: Number(match[2]) };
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
    `  after ${report.tests} passing tests (${report.discarded} discarded) in ${report.ms} ms, seed ${report.seed}`,
  );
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
