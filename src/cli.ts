#!/usr/bin/env bun
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ScreeFailure, show } from "./check.ts";
import type { Report } from "./coverage.ts";
import type { SchemaOptions } from "./effect.ts";
import type { Gen } from "./gen.ts";
import type { Site } from "./instrument.ts";
import { verify } from "./verify.ts";

const USAGE = `usage: scree <command>

  scree guide                          the playbook for hunting bugs with scree; read it first
  scree check [--json] [--config f]    verify every generator and Effect Schema scree.json names
  scree gaps <report.json> [--top n]   the functions a run left least covered, and each property's
                                       discards and failures
  scree gain <baseline.json> <run.json> [--json]
                                       branches the run reached that the baseline didn't; exits 0
                                       only when it gained more than it lost

scree.json: { "modules": ["src/schemas.ts"], "tests": 200, "maxSize": 30, "seed": 1,
              "overrides": "test/overrides.ts" }
"overrides" names a module whose default export is fromSchema's options, { overrides, repairs },
keyed by schema identifier. A report is what SCREE_REPORT names under a coverage host.

scree check exits 0 when every subject holds, 1 when a law breaks, 2 when scree cannot draw for a
subject.`;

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
  if (command === "guide") {
    process.stdout.write(readFileSync(new URL("guide.md", import.meta.url), "utf8"));
    return 0;
  }
  if (command === "gaps") return gapsCommand(flags);
  if (command === "gain") return gainCommand(flags);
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

function gapsCommand(flags: ReadonlyArray<string>): number {
  const file = flags.find((flag, i) => !flag.startsWith("--") && flags[i - 1] !== "--top");
  if (file === undefined) throw new Error("scree: gaps needs a report file; see scree --help");
  const at = flags.indexOf("--top");
  const top = at === -1 ? 20 : Number(flags[at + 1]);
  if (!Number.isSafeInteger(top) || top < 1) {
    throw new Error(`scree: --top must be a whole number above 0, got ${flags[at + 1]}`);
  }
  process.stdout.write(`${renderGaps(readReport(file), top)}\n`);
  return 0;
}

export function renderGaps(report: Report, top: number): string {
  const lines = [`${report.reached} of ${report.sites} sites reached`];
  for (const run of report.properties) {
    const reached = run.reached === undefined ? "" : `, reached ${run.reached}`;
    lines.push(
      `property "${run.name}": ${run.status}, ${run.tests} tests, ${run.discarded} discarded, ${run.mutants} mutants${reached}`,
    );
    for (const failure of run.failures) {
      lines.push(`  ${failure.message.split("\n")[0]}`);
      lines.push(`    counterexample ${failure.counterexample}; SCREE_REPLAY=${failure.replay}`);
    }
  }
  const open = report.functions.filter((gap) => gap.unreached.length > 0);
  lines.push(
    `${open.length} functions with unreached sites${open.length > top ? `, top ${top}` : ""}:`,
  );
  for (const gap of open.slice(0, top)) {
    lines.push(
      `  ${relative(process.cwd(), gap.file)} ${gap.function}: ${gap.reached} of ${gap.sites}`,
    );
    for (const site of gap.unreached) lines.push(`    line ${site.line}: ${site.label}`);
  }
  return lines.join("\n");
}

export interface Gain {
  readonly gained: ReadonlyArray<Site>;
  readonly lost: ReadonlyArray<Site>;
  readonly failures: number;
}

// Sites are matched by file, position and label, since their indices differ between processes. A
// site counts only in files both reports instrumented.
export function gain(baseline: Report, run: Report): Gain {
  const key = (site: Site) => `${site.file}:${site.line}:${site.column}:${site.label}`;
  const files = (report: Report) => new Set(report.functions.map((gap) => gap.file));
  const missedBefore = new Set(baseline.unreached.map(key));
  const missedAfter = new Set(run.unreached.map(key));
  const before = files(baseline);
  const after = files(run);
  const order = (a: Site, b: Site) =>
    a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;
  return {
    gained: [
      ...baseline.unreached.filter((site) => after.has(site.file) && !missedAfter.has(key(site))),
    ].sort(order),
    lost: [
      ...run.unreached.filter((site) => before.has(site.file) && !missedBefore.has(key(site))),
    ].sort(order),
    failures: run.properties.reduce((sum, one) => sum + one.failures.length, 0),
  };
}

function gainCommand(flags: ReadonlyArray<string>): number {
  const files = flags.filter((flag) => !flag.startsWith("--"));
  if (files.length !== 2) {
    throw new Error("scree: gain needs a baseline report and a run report; see scree --help");
  }
  const result = gain(readReport(files[0]!), readReport(files[1]!));
  if (flags.includes("--json")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    const lines = [
      `scree gain: ${result.gained.length} sites newly reached, ${result.lost.length} lost, ${result.failures} failures to triage`,
    ];
    for (const site of result.gained)
      lines.push(`  + ${relative(process.cwd(), site.file)}:${site.line} ${site.label}`);
    for (const site of result.lost)
      lines.push(`  - ${relative(process.cwd(), site.file)}:${site.line} ${site.label}`);
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  return result.gained.length > result.lost.length ? 0 : 1;
}

function readReport(file: string): Report {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolve(file), "utf8"));
  } catch (error) {
    throw new Error(`scree: cannot read the report ${file}`, { cause: error });
  }
  const report = raw as Partial<Report>;
  if (
    !Array.isArray(report.unreached) ||
    !Array.isArray(report.functions) ||
    !Array.isArray(report.properties)
  ) {
    throw new Error(
      `scree: ${file} is not a scree report; SCREE_REPORT writes one under a coverage host`,
    );
  }
  return report as Report;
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

// Run as the scree command, not imported: by bun from src/, or by node from the built package.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${messageOf(error)}\n`);
      process.exit(2);
    },
  );
}
