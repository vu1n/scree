#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { ScreeFailure, show } from "./check.ts";
import type { SchemaOptions } from "./effect.ts";
import type { Gen } from "./gen.ts";
import { verify } from "./verify.ts";

const USAGE = `usage: scree check [--json] [--config <file>]

Verifies every generator and every Effect Schema exported by the modules that scree.json names:
drawn values, shrink candidates and mutants stay in support, and shrinking ends.

scree.json: { "modules": ["src/schemas.ts"], "tests": 200, "maxSize": 30, "seed": 1,
              "overrides": "test/overrides.ts" }
"overrides" names a module whose default export is fromSchema's options, { overrides, repairs },
keyed by schema identifier.

Exits 0 when every subject holds, 1 when a law breaks, 2 when scree cannot draw for a subject.`;

interface Settings {
  readonly modules: ReadonlyArray<string>;
  readonly tests: number;
  readonly maxSize: number;
  readonly seed: number | undefined;
  readonly overrides: string | undefined;
}

export interface Outcome {
  readonly subject: string;
  // "broken": a generator law failed. "undrawable": scree could not draw for it at all.
  readonly status: "ok" | "broken" | "undrawable";
  readonly tests: number;
  readonly ms: number;
  readonly message?: string;
  readonly replay?: string;
  readonly counterexample?: string;
}

export async function main(argv: ReadonlyArray<string>): Promise<number> {
  const [command, ...flags] = argv;
  if (command !== "check") {
    process.stderr.write(`${USAGE}\n`);
    return command === undefined || command === "--help" ? 0 : 2;
  }
  const json = flags.includes("--json");
  const at = flags.indexOf("--config");
  const file = resolve(at === -1 ? "scree.json" : (flags[at + 1] ?? "scree.json"));
  const settings = readSettings(file);
  const outcomes = await checkModules(settings);
  if (json) process.stdout.write(`${JSON.stringify(outcomes, null, 2)}\n`);
  else process.stdout.write(`${render(outcomes)}\n`);
  if (outcomes.some((outcome) => outcome.status === "undrawable")) return 2;
  return outcomes.some((outcome) => outcome.status === "broken") ? 1 : 0;
}

export async function checkModules(settings: Settings): Promise<Array<Outcome>> {
  const options =
    settings.overrides === undefined
      ? {}
      : ((await load(settings.overrides)).default as SchemaOptions | undefined);
  if (options === undefined || typeof options !== "object") {
    throw new Error(`scree: ${settings.overrides} must default-export { overrides, repairs }`);
  }
  const outcomes: Array<Outcome> = [];
  for (const path of settings.modules) {
    const exports = await load(path);
    for (const [name, value] of Object.entries(exports).sort(([a], [b]) => a.localeCompare(b))) {
      const subject = `${path}:${name}`;
      let gen: Gen<unknown>;
      if (isGen(value)) gen = value;
      else if (isSchema(value)) {
        try {
          const { fromSchema } = await import("./effect.ts");
          gen = fromSchema(value as never, options);
        } catch (error) {
          outcomes.push({
            subject,
            status: "undrawable",
            tests: 0,
            ms: 0,
            message: messageOf(error),
          });
          continue;
        }
      } else continue;
      outcomes.push(await verifyOne(subject, gen, settings));
    }
  }
  return outcomes;
}

async function verifyOne(subject: string, gen: Gen<unknown>, settings: Settings): Promise<Outcome> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  try {
    const report = await verify(gen, {
      tests: settings.tests,
      maxSize: settings.maxSize,
      ...(settings.seed === undefined ? {} : { seed: settings.seed }),
    });
    return { subject, status: "ok", tests: report.tests, ms: ms() };
  } catch (error) {
    if (!(error instanceof ScreeFailure)) {
      return { subject, status: "undrawable", tests: 0, ms: ms(), message: messageOf(error) };
    }
    const failure = error.report.failures[0]!;
    // A law is broken only where the law said so; an error scree raised while drawing means it
    // could not draw, and any other error came from the subject's own code.
    const undrawable = /^\w*Error: scree:/.test(failure.message);
    return {
      subject,
      status: undrawable ? "undrawable" : "broken",
      tests: error.report.tests,
      ms: ms(),
      message: failure.message,
      replay: failure.replay,
      counterexample: show(failure.counterexample),
    };
  }
}

function render(outcomes: ReadonlyArray<Outcome>): string {
  const lines = outcomes.map((outcome) => {
    const head = `${outcome.status === "ok" ? "ok        " : outcome.status.padEnd(10)} ${outcome.subject}`;
    if (outcome.status === "ok") return `${head} (${outcome.tests} draws, ${outcome.ms} ms)`;
    const detail = [`    ${outcome.message}`];
    if (outcome.status === "broken") {
      detail.push(
        `    at verify's [seed, size] ${outcome.counterexample}; rerun with SCREE_REPLAY=${outcome.replay}`,
      );
    }
    return [head, ...detail].join("\n");
  });
  const count = (status: Outcome["status"]) => outcomes.filter((o) => o.status === status).length;
  lines.push(
    `scree check: ${count("ok")} ok, ${count("broken")} broken, ${count("undrawable")} undrawable`,
  );
  return lines.join("\n");
}

function readSettings(file: string): Settings {
  if (!existsSync(file))
    throw new Error(`scree: no ${file}; scree check reads its modules from it`);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`scree: ${file} is not JSON`, { cause: error });
  }
  const modules = raw.modules;
  if (
    !Array.isArray(modules) ||
    modules.length === 0 ||
    !modules.every((m) => typeof m === "string")
  ) {
    throw new Error(`scree: ${file}: "modules" must be a non-empty list of paths`);
  }
  const whole = (key: string, fallback: number | undefined): number | undefined => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      throw new Error(
        `scree: ${file}: "${key}" must be a whole number, got ${JSON.stringify(value)}`,
      );
    }
    return value as number;
  };
  if (raw.overrides !== undefined && typeof raw.overrides !== "string") {
    throw new Error(`scree: ${file}: "overrides" must be a module path`);
  }
  return {
    modules: modules as Array<string>,
    tests: whole("tests", 200)!,
    maxSize: whole("maxSize", 30)!,
    seed: whole("seed", undefined),
    overrides: raw.overrides as string | undefined,
  };
}

async function load(path: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(resolve(path)).href)) as Record<string, unknown>;
}

function isGen(value: unknown): value is Gen<unknown> {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    ["draw", "shrink", "mutate", "contains", "size"].every(
      (hook) => typeof candidate[hook] === "function",
    )
  );
}

// Structural, so a schema built by the consumer's copy of effect is recognised too.
function isSchema(value: unknown): boolean {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
  const ast = (value as { ast?: unknown }).ast;
  return (
    typeof ast === "object" && ast !== null && typeof (ast as { _tag?: unknown })._tag === "string"
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${messageOf(error)}\n`);
      process.exit(2);
    },
  );
}
