import { gen, type Gen } from "./gen.ts";
import type { Source } from "./source.ts";

export { regex } from "./regex.ts";

export function int(lo: number, hi: number): Gen<number> {
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo > hi) {
    throw new RangeError(`scree: int needs safe integers lo <= hi, got ${lo}, ${hi}`);
  }
  const target = lo > 0 ? lo : Math.min(hi, 0);
  const contains = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= lo && (value as number) <= hi;
  return gen({
    name: `int(${lo}, ${hi})`,
    draw: (source) => source.int(lo, hi),
    *shrink(value) {
      if (value === target) return;
      yield target;
      const distance = value - target;
      for (let step = Math.trunc(distance / 2); step !== 0; step = Math.trunc(step / 2)) {
        if (value - step !== target) yield value - step;
      }
    },
    mutate(value, source, size) {
      const reach = Math.max(1, Math.min(size, hi - lo));
      const moved = value + (source.bool() ? 1 : -1) * source.int(1, reach);
      return Math.min(hi, Math.max(lo, moved));
    },
    contains,
    size: (value) => Math.abs(value - target),
  });
}

export const nat = (max: number): Gen<number> => int(0, max);

// The values at and next to the ends of [lo, hi] and around zero, nearest zero first.
export function edges(lo: number, hi: number): Gen<number> {
  const candidates = [0, 1, -1, lo, lo + 1, hi, hi - 1].filter((x) => x >= lo && x <= hi);
  const unique = [...new Set(candidates)].sort((a, b) => Math.abs(a) - Math.abs(b) || b - a);
  return { ...elements(...unique), name: `edges(${lo}, ${hi})` };
}

// Mostly uniform, with one draw in five at an edge.
export const integer = (lo: number, hi: number): Gen<number> =>
  frequency([4, int(lo, hi)], [1, edges(lo, hi)]);

// Finite numbers in [lo, hi], uniform with one draw in five at 0 or an end. A value shrinks toward
// the point of the range nearest zero, first to a whole number.
export function float(lo: number, hi: number): Gen<number> {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
    throw new RangeError(`scree: float needs finite lo <= hi, got ${lo}, ${hi}`);
  }
  const target = Math.min(hi, Math.max(lo, 0));
  const contains = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= lo && value <= hi;
  const ends = [target, lo, hi];
  return gen({
    name: `float(${lo}, ${hi})`,
    draw: (source) => (source.bool(0.2) ? source.pick(ends) : lo + source.float() * (hi - lo)),
    *shrink(value) {
      if (value === target) return;
      yield target;
      const whole = Math.trunc(value);
      if (
        whole !== value &&
        contains(whole) &&
        Math.abs(whole - target) < Math.abs(value - target)
      ) {
        yield whole;
      }
      for (let step = (value - target) / 2, i = 0; i < 16 && step !== 0; step /= 2, i++) {
        const next = value - step;
        if (next !== value && next !== target && contains(next)) yield next;
      }
    },
    mutate: (value, source) =>
      Math.min(hi, Math.max(lo, value + (source.float() - 0.5) * (Math.abs(value) + 1))),
    contains,
    size: (value) => Math.abs(value - target),
  });
}

export const bool: Gen<boolean> = gen({
  name: "bool",
  draw: (source) => source.bool(),
  shrink: (value) => (value ? [false] : []),
  mutate: (value) => !value,
  contains: (value): value is boolean => typeof value === "boolean",
  size: (value) => (value ? 1 : 0),
});

export function constant<const A>(value: A): Gen<A> {
  return gen({
    name: `constant(${String(value)})`,
    draw: () => value,
    contains: (candidate): candidate is A => equal(candidate, value),
  });
}

// One of the given values; a value shrinks to the ones listed before it.
export function elements<const A>(...values: ReadonlyArray<A>): Gen<A> {
  if (values.length === 0) throw new RangeError("scree: elements needs at least one value");
  const index = (value: unknown) => values.findIndex((candidate) => equal(candidate, value));
  return gen({
    name: `elements(${values.length})`,
    draw: (source) => source.pick(values),
    shrink: (value) => values.slice(0, index(value)),
    mutate: (_value, source) => source.pick(values),
    contains: (value): value is A => index(value) >= 0,
    size: index,
  });
}

// Picks a member by weight. A value belongs to the first member that contains it, which shrinks,
// mutates and measures it.
export function frequency<A>(...members: ReadonlyArray<readonly [number, Gen<A>]>): Gen<A> {
  if (members.length === 0) throw new RangeError("scree: frequency needs at least one member");
  for (const [weight, member] of members) {
    if (!(weight > 0)) throw new RangeError(`scree: ${member.name} has weight ${weight}, not > 0`);
  }
  const total = members.reduce((sum, [weight]) => sum + weight, 0);
  const pick = (source: Source): Gen<A> => {
    let at = source.float() * total;
    for (const [weight, member] of members) {
      at -= weight;
      if (at < 0) return member;
    }
    return members[members.length - 1]![1];
  };
  const owner = (value: unknown): Gen<A> | undefined =>
    members.find(([, member]) => member.contains(value))?.[1];
  return gen({
    name: members.map(([weight, member]) => `${weight}×${member.name}`).join(" | "),
    draw: (source, size) => pick(source).draw(source, size),
    shrink: (value) => owner(value)?.shrink(value) ?? [],
    mutate: (value, source, size) => {
      const member = owner(value);
      return member !== undefined && source.bool(0.7)
        ? member.mutate(value, source, size)
        : pick(source).draw(source, size);
    },
    contains: (value): value is A => owner(value) !== undefined,
    size: (value) => owner(value)?.size(value) ?? 0,
  });
}

type Of<G> = G extends Gen<infer A> ? A : never;

export const oneOf = <const G extends ReadonlyArray<Gen<unknown>>>(
  ...members: G
): Gen<Of<G[number]>> =>
  frequency(...members.map((member) => [1, member as Gen<Of<G[number]>>] as const));

export interface Length {
  readonly min?: number;
  readonly max?: number;
}

// The length grows with the run's size, up to `max`. Shrinking removes runs of elements before it
// shrinks any one element.
export function array<A>(item: Gen<A>, length: Length = {}): Gen<Array<A>> {
  const min = length.min ?? 0;
  const max = length.max ?? Number.POSITIVE_INFINITY;
  if (!Number.isSafeInteger(min) || min < 0 || min > max) {
    throw new RangeError(`scree: array needs 0 <= min <= max, got ${min}, ${max}`);
  }
  return gen({
    name: `array(${item.name})`,
    draw: (source, size) => {
      const n = source.int(min, Math.max(min, Math.min(max, size)));
      return Array.from({ length: n }, () => item.draw(source, size));
    },
    *shrink(values) {
      const n = values.length;
      const removable = n - min;
      const chunks = removable > 0 ? [removable] : [];
      for (let chunk = removable >> 1; chunk >= 1; chunk >>= 1) {
        if (chunk !== chunks.at(-1)) chunks.push(chunk);
      }
      for (const chunk of chunks) {
        for (let start = 0; start + chunk <= n; start += chunk) {
          yield spliced(values, start, chunk);
        }
      }
      for (let i = 0; i < n; i++) {
        for (const smaller of item.shrink(values[i] as A)) {
          yield replaced(values, i, smaller);
        }
      }
    },
    mutate: (values, source, size) => {
      const n = values.length;
      const i = n === 0 ? 0 : source.int(0, n - 1);
      const choice = source.int(0, 3);
      if (choice === 0 && n > min) return spliced(values, i, 1);
      // An insertion can land after the last element too, so a value can grow at its end.
      if (choice === 1 && n < max) {
        return spliced(values, source.int(0, n), 0, item.draw(source, size));
      }
      if (n === 0) return values;
      if (choice === 2) return replaced(values, i, item.draw(source, size));
      return replaced(values, i, item.mutate(values[i] as A, source, size));
    },
    contains: (value): value is Array<A> =>
      Array.isArray(value) &&
      value.length >= min &&
      value.length <= max &&
      value.every((element) => item.contains(element)),
    size: (values) => values.reduce((sum, value) => sum + 1 + item.size(value), 0),
  });
}

const ASCII = [
  ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ",
  ...`!"#$%&'()*+,-./:;<=>?@[\\]^_\`{|}~`,
];
export const ascii: Gen<string> = { ...elements(...ASCII), name: "ascii" };

export function string(char: Gen<string> = ascii, length: Length = {}): Gen<string> {
  const chars = array(char, length);
  return iso(chars, {
    name: `string(${char.name})`,
    to: (values) => values.join(""),
    from: (value) => Array.from(value),
    contains: (value): value is string =>
      typeof value === "string" && chars.contains(Array.from(value)),
  });
}

// A generator over B built from one over A and a bijection; shrinking, mutation and size go through
// `from`, so they keep working.
export function iso<A, B>(
  base: Gen<A>,
  map: {
    readonly name?: string;
    readonly to: (value: A) => B;
    readonly from: (value: B) => A;
    readonly contains: (value: unknown) => value is B;
  },
): Gen<B> {
  return gen({
    name: map.name ?? `iso(${base.name})`,
    draw: (source, size) => map.to(base.draw(source, size)),
    *shrink(value) {
      for (const smaller of base.shrink(map.from(value))) yield map.to(smaller);
    },
    mutate: (value, source, size) => map.to(base.mutate(map.from(value), source, size)),
    contains: map.contains,
    size: (value) => base.size(map.from(value)),
  });
}

// Drops shrinking and the support predicate, since `f` can't be undone; use `iso` when it can.
export function map<A, B>(base: Gen<A>, f: (value: A) => B, name?: string): Gen<B> {
  return gen({
    name: name ?? `map(${base.name})`,
    draw: (source, size) => f(base.draw(source, size)),
  });
}

type Values<T extends ReadonlyArray<Gen<unknown>>> = {
  -readonly [K in keyof T]: T[K] extends Gen<infer A> ? A : never;
};

export function tuple<const T extends ReadonlyArray<Gen<unknown>>>(...members: T): Gen<Values<T>> {
  return gen({
    name: `tuple(${members.map((member) => member.name).join(", ")})`,
    draw: (source, size) => members.map((member) => member.draw(source, size)) as Values<T>,
    *shrink(values) {
      for (let i = 0; i < members.length; i++) {
        for (const smaller of members[i]!.shrink(values[i]))
          yield replaced(values, i, smaller) as Values<T>;
      }
    },
    mutate: (values, source, size) => {
      if (members.length === 0) return values;
      const i = source.int(0, members.length - 1);
      return replaced(values, i, members[i]!.mutate(values[i], source, size)) as Values<T>;
    },
    contains: (value): value is Values<T> =>
      Array.isArray(value) &&
      value.length === members.length &&
      members.every((member, i) => member.contains(value[i])),
    size: (values) => members.reduce((sum, member, i) => sum + member.size(values[i]), 0),
  });
}

type Fields<T extends Readonly<Record<string, Gen<unknown>>>> = {
  -readonly [K in keyof T]: T[K] extends Gen<infer A> ? A : never;
};

export function record<const T extends Readonly<Record<string, Gen<unknown>>>>(
  shape: T,
): Gen<Fields<T>> {
  const keys = Object.keys(shape) as Array<keyof T & string>;
  const field = (key: keyof T & string): Gen<unknown> => shape[key]!;
  return gen({
    name: `record(${keys.join(", ")})`,
    draw: (source, size) =>
      Object.fromEntries(keys.map((key) => [key, field(key).draw(source, size)])) as Fields<T>,
    *shrink(value) {
      for (const key of keys) {
        for (const smaller of field(key).shrink(value[key])) yield { ...value, [key]: smaller };
      }
    },
    mutate: (value, source, size) => {
      if (keys.length === 0) return value;
      const key = source.pick(keys);
      return { ...value, [key]: field(key).mutate(value[key], source, size) };
    },
    contains: (value): value is Fields<T> =>
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every(
        (key) =>
          Object.hasOwn(value, key) && field(key).contains((value as Record<string, unknown>)[key]),
      ),
    size: (value) => keys.reduce((sum, key) => sum + field(key).size(value[key]), 0),
  });
}

// `undefined` about one draw in five; any value shrinks to `undefined` first.
export function option<A>(base: Gen<A>): Gen<A | undefined> {
  return gen({
    name: `option(${base.name})`,
    draw: (source, size) => (source.bool(0.2) ? undefined : base.draw(source, size)),
    *shrink(value) {
      if (value === undefined) return;
      yield undefined;
      yield* base.shrink(value);
    },
    mutate: (value, source, size) =>
      value === undefined || source.bool(0.2)
        ? base.draw(source, size)
        : base.mutate(value, source, size),
    contains: (value): value is A | undefined => value === undefined || base.contains(value),
    size: (value) => (value === undefined ? 0 : 1 + base.size(value)),
  });
}

// For recursive generators: the body is built on first use.
export function lazy<A>(name: string, build: () => Gen<A>): Gen<A> {
  let built: Gen<A> | undefined;
  const get = (): Gen<A> => (built ??= build());
  return {
    name,
    draw: (source, size) => get().draw(source, size),
    shrink: (value) => get().shrink(value),
    mutate: (value, source, size) => get().mutate(value, source, size),
    contains: (value): value is A => get().contains(value),
    size: (value) => get().size(value),
  };
}

// Structural equality over the values generators produce: primitives (by Object.is), arrays and
// plain objects.
export function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) =>
      Object.hasOwn(b, key) &&
      equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

// Copies, not Array.prototype.toSpliced/with: scree ships its source, which consumers typecheck under
// their own lib, so it keeps to ES2022.
function spliced<A>(values: ReadonlyArray<A>, start: number, count: number, ...items: A[]): A[] {
  return [...values.slice(0, start), ...items, ...values.slice(start + count)];
}

function replaced<A>(values: ReadonlyArray<A>, index: number, value: A): A[] {
  const copy = [...values];
  copy[index] = value;
  return copy;
}
