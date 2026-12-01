import { readFileSync } from "node:fs";

import { renderCoverage } from "./html.ts";
import { CAPACITY, instrument, type Site } from "./instrument.ts";

// `sites` has holes where another process instrumented a module this one never ran.
interface State {
  readonly counters: Uint32Array;
  readonly reached: Uint8Array;
  readonly sites: Array<Site | undefined>;
  // Set when code a host instrumented first runs in this process, wherever it was instrumented.
  hosted?: boolean;
  runs?: Array<Run>;
}

// One finished check or explore, as the gaps report lists it.
export interface Run {
  readonly name: string;
  readonly status: "passed" | "failed" | "gave up";
  readonly seed: number;
  readonly tests: number;
  readonly discarded: number;
  readonly mutants: number;
  readonly ms: number;
  readonly reached: number | undefined;
  readonly failures: ReadonlyArray<{
    readonly message: string;
    readonly replay: string;
    readonly counterexample: string;
  }>;
}

export function record(run: Run): void {
  (state.runs ??= []).push(run);
}

declare global {
  var __scree: Uint32Array | undefined;
  var __screeState: State | undefined;
}

// One state per process, on globalThis: the preload and a test can reach this module by different
// specifiers, and both must count into the same array.
globalThis.__screeState ??= {
  counters: new Uint32Array(CAPACITY),
  reached: new Uint8Array(CAPACITY),
  sites: [],
};
const state: State = globalThis.__screeState;
globalThis.__scree = state.counters;

export function instrumentFile(file: string, source: string): string {
  const { code, sites } = instrument(source, file, state.sites.length, true);
  if (state.sites.length + sites.length > CAPACITY)
    throw new Error(`scree: more than ${CAPACITY} sites; ${file} would overflow the counters`);
  state.sites.push(...sites);
  return code;
}

export const active = (): boolean => state.hosted === true;

export const sites = (): number => state.sites.filter((one) => one !== undefined).length;

export interface Case<A> {
  readonly value: A;
  readonly hit: ReadonlyArray<number>;
  readonly novel: ReadonlyArray<number>;
}

export async function measure<A>(run: () => Promise<A> | A): Promise<Case<A>> {
  const { counters, reached, sites } = state;
  counters.fill(0, 0, sites.length);
  const value = await run();
  const hit: Array<number> = [];
  const novel: Array<number> = [];
  for (let i = 0; i < sites.length; i++) {
    if (counters[i] === 0) continue;
    hit.push(i);
    if (reached[i] === 0) novel.push(i);
    reached[i] = 1;
  }
  return { value, hit, novel };
}

// A function's sites, keyed by file and the name its sites are labelled with.
export interface Gap {
  readonly file: string;
  readonly function: string;
  readonly sites: number;
  readonly reached: number;
  readonly unreached: ReadonlyArray<{ readonly line: number; readonly label: string }>;
}

export interface Report {
  readonly sites: number;
  readonly reached: number;
  readonly unreached: ReadonlyArray<Site>;
  // Every instrumented function, the most unreached sites first.
  readonly functions: ReadonlyArray<Gap>;
  readonly properties: ReadonlyArray<Run>;
}

export function report(): Report {
  const { counters, reached, sites } = state;
  const unreached: Array<Site> = [];
  let known = 0;
  let count = 0;
  for (let i = 0; i < sites.length; i++) {
    const one = sites[i];
    if (one === undefined) continue;
    known++;
    if (counters[i] !== 0) reached[i] = 1;
    if (reached[i] === 1) count++;
    else unreached.push(one);
  }
  return {
    sites: known,
    reached: count,
    unreached,
    functions: gaps(),
    properties: state.runs ?? [],
  };
}

function gaps(): Array<Gap> {
  const byFunction = new Map<
    string,
    { file: string; name: string; sites: number; missed: Array<Site> }
  >();
  state.sites.forEach((one, i) => {
    if (one === undefined) return;
    const name = one.kind === "function" ? one.label : one.label.split(": ")[0]!;
    const key = `${one.file}\0${name}`;
    const gap = byFunction.get(key) ?? { file: one.file, name, sites: 0, missed: [] };
    gap.sites++;
    if (state.reached[i] !== 1) gap.missed.push(one);
    byFunction.set(key, gap);
  });
  return [...byFunction.values()]
    .map((gap) => ({
      file: gap.file,
      function: gap.name,
      sites: gap.sites,
      reached: gap.sites - gap.missed.length,
      unreached: [...gap.missed]
        .sort((a, b) => a.line - b.line || a.column - b.column)
        .map((one) => ({ line: one.line, label: one.label })),
    }))
    .sort((a, b) => b.unreached.length - a.unreached.length || a.file.localeCompare(b.file));
}

export const site = (index: number): Site | undefined => state.sites[index];

// The run's coverage as one static HTML page of the instrumented sources.
export function html(): string {
  report();
  const { reached, sites } = state;
  return renderCoverage(
    sites.flatMap((one, i) => (one === undefined ? [] : [{ ...one, reached: reached[i] === 1 }])),
    (file) => readFileSync(file, "utf8"),
  );
}
