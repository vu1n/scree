import { readFileSync } from "node:fs";

import { renderCoverage } from "./html.ts";
import { instrument, type Site } from "./instrument.ts";

const CAPACITY = 1 << 20;

interface State {
  readonly counters: Uint32Array;
  readonly reached: Uint8Array;
  readonly sites: Array<Site>;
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
  const { code, sites } = instrument(source, file, state.sites.length);
  if (state.sites.length + sites.length > CAPACITY)
    throw new Error(`scree: more than ${CAPACITY} sites; ${file} would overflow the counters`);
  state.sites.push(...sites);
  return code;
}

export const active = (): boolean => state.sites.length > 0;

export const sites = (): number => state.sites.length;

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

export interface Report {
  readonly sites: number;
  readonly reached: number;
  readonly unreached: ReadonlyArray<Site>;
}

export function report(): Report {
  const { counters, reached, sites } = state;
  const unreached: Array<Site> = [];
  let count = 0;
  for (let i = 0; i < sites.length; i++) {
    if (counters[i] !== 0) reached[i] = 1;
    if (reached[i] === 1) count++;
    else unreached.push(sites[i]!);
  }
  return { sites: sites.length, reached: count, unreached };
}

export const site = (index: number): Site | undefined => state.sites[index];

// The run's coverage as one static HTML page of the instrumented sources.
export function html(): string {
  report();
  const { reached, sites } = state;
  return renderCoverage(
    sites.map((one, i) => ({ ...one, reached: reached[i] === 1 })),
    (file) => readFileSync(file, "utf8"),
  );
}
