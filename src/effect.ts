import { Cause, Effect, Exit, Schema, SchemaAST } from "effect";

import type { Property } from "./check.ts";
import { extend, gen, type Gen } from "./gen.ts";
import * as gens from "./gens.ts";
import type { Source } from "./source.ts";

export interface SchemaOptions {
  // Generators to use instead of deriving one, keyed by a schema's `identifier` annotation.
  readonly overrides?: Readonly<Record<string, Gen<unknown>>>;
  // Functions that turn a drawn value into one that passes the schema's own filters, keyed by
  // identifier: the way to satisfy a cross-field rule, such as outcomes listed in item order,
  // without writing the whole generator by hand.
  // oxlint-disable-next-line typescript/no-explicit-any
  readonly repairs?: Readonly<Record<string, (value: any) => unknown>>;
}

// A generator for a schema's Type side. Its support predicate is `Schema.is`, so every value it
// draws, shrinks to or mutates into passes the schema, checks included.
export function fromSchema<S extends Schema.Top>(
  schema: S,
  options: SchemaOptions = {},
): Gen<S["Type"]> {
  const context: Context = { options, cache: new Map(), repaired: false };
  return compile(SchemaAST.toType(schema.ast), "<root>", context) as Gen<S["Type"]>;
}

// A property written as an Effect. A failure or defect fails the case with the error it carries,
// so it is told apart from other failures by where that error was made.
export function effectProperty<A>(
  property: (value: A) => Effect.Effect<boolean | void, unknown>,
): Property<A> {
  return async (value) => {
    const exit = await Effect.runPromiseExit(property(value));
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
}

type Constraint = Schema.Annotations.ToArbitrary.GenerationConstraint;

const DRAWS_PER_VALUE = 100;

interface Context {
  readonly options: SchemaOptions;
  readonly cache: Map<SchemaAST.AST, Gen<unknown>>;
  // Whether any schema compiled so far has a repair; compiling is lazy, so this grows as it goes.
  repaired: boolean;
}

function compile(ast: SchemaAST.AST, path: string, context: Context): Gen<unknown> {
  const { options, cache } = context;
  const cached = cache.get(ast);
  if (cached !== undefined) return cached;
  const identifier = SchemaAST.resolveIdentifier(ast);
  const override = identifier === undefined ? undefined : options.overrides?.[identifier];
  const repair = identifier === undefined ? undefined : options.repairs?.[identifier];
  if (repair !== undefined) context.repaired = true;
  if (override !== undefined) return override;
  const where = identifier ?? path;
  const lazy = gens.lazy(where, () => {
    const { constraint, filtered } = checksOf(ast);
    const base = node(ast, where, constraint, (child, step) =>
      compile(child, `${path}${step}`, context),
    );
    const is = Schema.is(Schema.make(ast));
    const root = path === "<root>";
    return guard(base, is, where, filtered, repair, {
      root,
      sized: () => root && context.repaired,
    });
  });
  cache.set(ast, lazy);
  return lazy;
}

function checksOf(ast: SchemaAST.AST): { constraint: Constraint; filtered: boolean } {
  let constraint: Constraint = {};
  let filtered = false;
  const visit = (check: SchemaAST.Check<unknown>): void => {
    const next = check.annotations?.arbitraryConstraint as Constraint | undefined;
    if (next !== undefined) {
      // Only the first pattern shapes the draw, so a later one must not replace it.
      const patterns = constraint.patterns ?? next.patterns;
      constraint = { ...constraint, ...next, ...(patterns === undefined ? {} : { patterns }) };
    }
    if (check._tag === "Filter") filtered = true;
    else for (const inner of check.checks) visit(inner);
  };
  for (const check of ast.checks ?? []) visit(check);
  return { constraint, filtered };
}

// The schema decides support. Every value goes through `repair` first. Draws and mutants that
// still fail its checks are drawn again, a bounded number of times and at a growing size, since a
// minimum length can rule out every value at size 0; shrink candidates that fail them are dropped.
function guard(
  base: Gen<unknown>,
  is: (value: unknown) => boolean,
  where: string,
  filtered: boolean,
  repair: ((value: unknown) => unknown) | undefined,
  // Shrink candidates are checked only at the root: Schema.is there covers every level below, and
  // checking at each level would cost one check per level of nesting for every candidate. A repair
  // anywhere can undo a shrink step, so with repairs the root also keeps only smaller candidates.
  at: { readonly root: boolean; readonly sized: () => boolean },
): Gen<unknown> {
  const contains = (value: unknown): value is unknown => is(value);
  const fix = repair ?? ((value: unknown) => value);
  const draw = (source: Source, size: number): unknown => {
    for (let i = 0; i < DRAWS_PER_VALUE; i++) {
      const value = fix(base.draw(source, Math.max(size, i)));
      if (!filtered || contains(value)) return value;
    }
    throw new Error(
      `scree: ${where}: no value in ${DRAWS_PER_VALUE} draws passed its checks; give it a generator in overrides, or a function in repairs that makes a drawn value pass`,
    );
  };
  return extend(base, {
    name: where,
    draw,
    *shrink(value) {
      const sized = at.sized();
      const size = sized ? base.size(value) : 0;
      for (const candidate of base.shrink(value)) {
        const repaired = fix(candidate);
        if (!at.root) yield repaired;
        else if (contains(repaired) && (!sized || base.size(repaired) < size)) yield repaired;
      }
    },
    mutate(value, source, size) {
      const mutant = fix(base.mutate(value, source, size));
      return contains(mutant) ? mutant : draw(source, size);
    },
    contains,
  });
}

function node(
  ast: SchemaAST.AST,
  where: string,
  constraint: Constraint,
  child: (ast: SchemaAST.AST, step: string) => Gen<unknown>,
): Gen<unknown> {
  switch (ast._tag) {
    case "Null":
      return gens.constant(null);
    case "Undefined":
    case "Void":
      return gens.constant(undefined);
    case "Literal":
      return gens.constant(ast.literal);
    case "UniqueSymbol":
      return gens.constant(ast.symbol);
    case "Boolean":
      return gens.bool;
    case "Enum":
      return gens.elements(...ast.enums.map(([, value]) => value));
    case "String": {
      // The first pattern shapes the draw; the schema's own check enforces the rest, and lengths.
      const pattern = constraint.patterns?.[0];
      return pattern === undefined
        ? gens.string(gens.ascii, lengthOf(constraint))
        : gens.regex(new RegExp(pattern.source, pattern.flags));
    }
    case "Number":
      return number(constraint);
    case "BigInt":
      return gens.iso(gens.integer(-(2 ** 53) + 1, 2 ** 53 - 1), {
        name: "bigint",
        to: BigInt,
        from: Number,
        contains: (value): value is bigint => typeof value === "bigint",
      });
    case "Symbol":
      return gens.elements(Symbol.for("scree.a"), Symbol.for("scree.b"));
    case "Unknown":
    case "Any":
      return gens.oneOf(gens.constant(null), gens.bool, gens.integer(-100, 100), gens.string());
    case "ObjectKeyword":
      return gens.record({});
    case "Arrays":
      return arrays(ast, constraint, child);
    case "Objects":
      return objects(ast, child);
    case "Union":
      return union(ast, child);
    case "Suspend": {
      const inner = child(ast.thunk(), "");
      // Each step into a recursive schema halves the size, so arrays under it end up empty.
      return extend(inner, { draw: (source, size) => inner.draw(source, size >> 1) });
    }
    case "Declaration":
      return declaration(ast, where);
    case "Never":
      throw new Error(`scree: ${where}: Never has no values to draw`);
    case "TemplateLiteral":
      throw new Error(
        `scree: ${where}: template literals have no generator yet; pass one in overrides`,
      );
  }
}

function lengthOf(constraint: Constraint): gens.Length {
  return {
    ...(constraint.minLength === undefined ? {} : { min: constraint.minLength }),
    ...(constraint.maxLength === undefined ? {} : { max: constraint.maxLength }),
  };
}

function number(constraint: Constraint): Gen<number> {
  const bound = (value: unknown, fallback: number) =>
    typeof value === "number" ? value : fallback;
  if (constraint.number === "integer") {
    const lo = Math.ceil(
      bound(constraint.minimum, -(2 ** 31)) + (constraint.exclusiveMinimum ? 1 : 0),
    );
    const hi = Math.floor(
      bound(constraint.maximum, 2 ** 31) - (constraint.exclusiveMaximum ? 1 : 0),
    );
    return gens.integer(
      Math.max(lo, Number.MIN_SAFE_INTEGER),
      Math.min(hi, Number.MAX_SAFE_INTEGER),
    );
  }
  const lo = bound(constraint.minimum, -1e9);
  const hi = bound(constraint.maximum, 1e9);
  const finite = gens.float(lo, hi);
  if (
    constraint.number === "finite" ||
    constraint.minimum !== undefined ||
    constraint.maximum !== undefined
  ) {
    return finite;
  }
  return gens.frequency<number>([9, finite], [1, gens.elements(Number.NaN, Infinity, -Infinity)]);
}

function arrays(
  ast: SchemaAST.Arrays,
  constraint: Constraint,
  child: (ast: SchemaAST.AST, step: string) => Gen<unknown>,
): Gen<unknown> {
  const head = ast.elements.map((element, i) => child(element, `[${i}]`));
  const [item, ...post] = ast.rest;
  const tail = post.map((element, i) => child(element, `[-${post.length - i}]`));
  const fixed = head.length + tail.length;
  if (item === undefined) return gens.tuple(...head);
  const { min, max } = lengthOf(constraint);
  const middle = gens.array(child(item, "[]"), {
    min: Math.max(0, (min ?? 0) - fixed),
    ...(max === undefined ? {} : { max: Math.max(0, max - fixed) }),
  });
  return gens.iso(gens.tuple(gens.tuple(...head), middle, gens.tuple(...tail)), {
    to: ([first, rest, last]) => [...first, ...rest, ...last],
    from: (values) => {
      const all = values as ReadonlyArray<unknown>;
      return [
        all.slice(0, head.length),
        all.slice(head.length, all.length - tail.length),
        all.slice(all.length - tail.length),
      ] as never;
    },
    contains: (value): value is Array<unknown> => Array.isArray(value),
  });
}

type Fields = Record<PropertyKey, unknown>;

function objects(
  ast: SchemaAST.Objects,
  child: (ast: SchemaAST.AST, step: string) => Gen<unknown>,
): Gen<unknown> {
  const fields = ast.propertySignatures.map((signature) => ({
    key: signature.name,
    gen: child(signature.type, `.${String(signature.name)}`),
    optional: SchemaAST.isOptional(signature.type),
  }));
  const named = new Map(fields.map((field) => [field.key, field.gen]));
  const index = ast.indexSignatures.map((signature, i) => ({
    key: child(signature.parameter, `[key ${i}]`),
    value: child(signature.type, `[value ${i}]`),
  }));
  const genOf = (key: PropertyKey): Gen<unknown> | undefined =>
    named.get(key) ?? index.find((entry) => entry.key.contains(key))?.value;
  const optional = new Set(fields.filter((field) => field.optional).map((field) => field.key));
  const droppable = (key: PropertyKey): boolean => optional.has(key) || !named.has(key);
  const draw = (source: Source, size: number): Fields => {
    const value: Fields = {};
    for (const entry of index) {
      const n = source.int(0, Math.min(size, 4));
      for (let i = 0; i < n; i++) {
        const key = entry.key.draw(source, size) as PropertyKey;
        if (!named.has(key)) value[key] = entry.value.draw(source, size);
      }
    }
    for (const field of fields) {
      if (!field.optional || source.bool(0.7)) value[field.key] = field.gen.draw(source, size);
    }
    return value;
  };
  return gen<Fields>({
    name: "object",
    draw,
    *shrink(value) {
      for (const key of Reflect.ownKeys(value)) {
        if (!droppable(key)) continue;
        const rest = { ...value };
        delete rest[key];
        yield rest;
      }
      for (const key of Reflect.ownKeys(value)) {
        for (const smaller of genOf(key)?.shrink(value[key]) ?? [])
          yield { ...value, [key]: smaller };
      }
    },
    mutate(value, source, size) {
      const keys = Reflect.ownKeys(value);
      if (keys.length === 0) return draw(source, size);
      const key = source.pick(keys);
      const field = genOf(key);
      return field === undefined
        ? value
        : { ...value, [key]: field.mutate(value[key], source, size) };
    },
    size: (value) =>
      Reflect.ownKeys(value).reduce(
        (sum, key) => sum + (droppable(key) ? 1 : 0) + (genOf(key)?.size(value[key]) ?? 0),
        0,
      ),
  }) as Gen<unknown>;
}

// At size 0 a union draws only from members that can't reach back into a recursive schema, so a
// recursive schema stops growing.
function union(
  ast: SchemaAST.Union,
  child: (ast: SchemaAST.AST, step: string) => Gen<unknown>,
): Gen<unknown> {
  const members = ast.types.map((member, i) => child(member, `|${i}`));
  const leaves = members.filter((_, i) => !recursive(ast.types[i]!, new Set()));
  const all = gens.oneOf(...members);
  const small = leaves.length === 0 ? all : gens.oneOf(...leaves);
  return extend(all, {
    draw: (source, size) => (size <= 1 ? small : all).draw(source, Math.max(0, size - 1)),
  });
}

function recursive(ast: SchemaAST.AST, seen: Set<SchemaAST.AST>): boolean {
  if (ast._tag === "Suspend") return true;
  if (seen.has(ast)) return false;
  seen.add(ast);
  switch (ast._tag) {
    case "Objects":
      return ast.propertySignatures.some((signature) => recursive(signature.type, seen));
    case "Union":
      return ast.types.some((member) => recursive(member, seen));
    case "Arrays":
      return ast.elements.some((element) => recursive(element, seen));
    default:
      return false;
  }
}

function declaration(ast: SchemaAST.Declaration, where: string): Gen<unknown> {
  const id = (ast.annotations as { representation?: { id?: string } } | undefined)?.representation
    ?.id;
  if (id === "effect/schema/Date") {
    return gens.iso(gens.integer(-8.64e15, 8.64e15), {
      name: "Date",
      to: (ms) => new Date(ms),
      from: (date) => date.getTime(),
      contains: (value): value is Date => value instanceof Date,
    });
  }
  if (id === "effect/schema/Json") return json;
  throw new Error(
    `scree: ${where}: no generator for the declaration ${id ?? "(unnamed)"}; pass one in overrides`,
  );
}

// Any JSON value: scalars four times in six, so a value's expected number of children stays below
// one and drawing ends.
const json: Gen<unknown> = gens.lazy("Json", () =>
  gens.frequency<unknown>(
    [
      4,
      gens.oneOf(
        gens.constant(null),
        gens.bool,
        gens.integer(-1000, 1000),
        gens.float(-1e6, 1e6),
        gens.string(gens.ascii, { max: 16 }),
      ),
    ],
    [1, gens.array(json, { max: 4 })],
    [
      1,
      gens.iso(gens.array(gens.tuple(gens.string(gens.ascii, { max: 8 }), json), { max: 4 }), {
        name: "JsonObject",
        to: (entries) => Object.fromEntries(entries),
        from: (object) => Object.entries(object),
        contains: (value): value is Record<string, unknown> =>
          typeof value === "object" &&
          value !== null &&
          Object.getPrototypeOf(value) === Object.prototype &&
          Object.values(value).every((child) => json.contains(child)),
      }),
    ],
  ),
);
