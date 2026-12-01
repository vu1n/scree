import type { Source } from "./source.ts";

// A generator owns everything scree does with its values: drawing, shrinking, mutating, telling
// whether a value is one it could produce, and measuring how big a value is.
export interface Gen<A> {
  readonly name: string;
  draw(source: Source, size: number): A;
  // Each candidate is in support (`contains`) and strictly smaller by `size`; the first is the
  // most aggressive step.
  shrink(value: A): Iterable<A>;
  // A nearby value, still in support.
  mutate(value: A, source: Source, size: number): A;
  contains(value: unknown): value is A;
  size(value: A): number;
}

export interface GenSpec<A> {
  readonly name: string;
  readonly draw: (source: Source, size: number) => A;
  readonly shrink?: (value: A) => Iterable<A>;
  readonly mutate?: (value: A, source: Source, size: number) => A;
  readonly contains?: (value: unknown) => value is A;
  readonly size?: (value: A) => number;
}

const UNCHECKED = Symbol("scree: no support predicate");

// Without a shrinker a value doesn't shrink; without a mutator a mutant is a fresh draw; without a
// support predicate every value is accepted.
export function gen<A>(spec: GenSpec<A>): Gen<A> {
  return {
    name: spec.name,
    draw: spec.draw,
    shrink: spec.shrink ?? (() => []),
    mutate: spec.mutate ?? ((_value, source, size) => spec.draw(source, size)),
    contains: spec.contains ?? ((value: unknown): value is A => value !== UNCHECKED),
    size: spec.size ?? (() => 0),
  };
}

// Replaces any of a generator's hooks; the rest stay as they were.
export function extend<A>(base: Gen<A>, hooks: Partial<GenSpec<A>>): Gen<A> {
  return {
    name: hooks.name ?? base.name,
    draw: hooks.draw ?? ((source, size) => base.draw(source, size)),
    shrink: hooks.shrink ?? ((value) => base.shrink(value)),
    mutate: hooks.mutate ?? ((value, source, size) => base.mutate(value, source, size)),
    contains: hooks.contains ?? ((value: unknown): value is A => base.contains(value)),
    size: hooks.size ?? ((value) => base.size(value)),
  };
}
