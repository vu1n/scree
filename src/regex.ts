import { gen, type Gen } from "./gen.ts";
import type { Source } from "./source.ts";

// A pattern is parsed into this tree. Character classes, escapes like \d and \p{L}, and `.` keep
// their source: whether a character belongs to one is asked of the RegExp engine itself.
type Node =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "class"; readonly choices: ReadonlyArray<string> }
  | { readonly kind: "alt"; readonly branches: ReadonlyArray<ReadonlyArray<Node>> }
  | { readonly kind: "repeat"; readonly node: Node; readonly min: number; readonly max: number };

// The characters a class may draw from: printable ASCII, whitespace and control characters, and a
// few letters, marks, symbols and invisible characters from beyond ASCII.
const ALPHABET: ReadonlyArray<string> = [
  ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i)),
  ...[
    0x09, 0x0a, 0x0d, 0x0b, 0x0c, 0x00, 0x07, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x2028, 0x2029, 0x200b,
    0x200d, 0x2060, 0xfeff, 0x3000,
  ].map((point) => String.fromCodePoint(point)),
  ..."éßøÆñçÄΩλжש日本語한😀🙂👍",
];

const UNBOUNDED = 8;
const TRIES = 100;

// Strings that match `pattern`, drawn from its structure. Lookarounds and \b are dropped while
// drawing and enforced by the support check, which is `pattern.test`.
export function regex(pattern: RegExp): Gen<string> {
  const flags = pattern.flags.replace(/[gy]/g, "");
  const test = new RegExp(pattern.source, flags);
  const tree = new Parser(pattern, flags).parse();
  const contains = (value: unknown): value is string =>
    typeof value === "string" && test.test(value);
  const loose = {
    kind: "repeat",
    node: { kind: "class", choices: ALPHABET },
    min: 0,
    max: 4,
  } as const;
  const whole: Array<Node> = [
    ...(tree.anchoredStart ? [] : [loose]),
    tree.root,
    ...(tree.anchoredEnd ? [] : [loose]),
  ];
  return gen({
    name: `regex(${pattern})`,
    draw(source, size) {
      for (let i = 0; i < TRIES; i++) {
        const value = whole.map((node) => emit(node, source, size)).join("");
        if (test.test(value)) return value;
      }
      throw new Error(
        `scree: regex ${pattern}: no draw matched in ${TRIES} tries; give it a generator of its own`,
      );
    },
    *shrink(value) {
      const chars = Array.from(value);
      for (let chunk = chars.length; chunk >= 1; chunk = Math.floor(chunk / 2)) {
        for (let start = 0; start + chunk <= chars.length; start += chunk) {
          const smaller = [...chars.slice(0, start), ...chars.slice(start + chunk)].join("");
          if (test.test(smaller)) yield smaller;
        }
      }
    },
    contains,
    size: (value) => Array.from(value).length,
  });
}

function emit(node: Node, source: Source, size: number): string {
  switch (node.kind) {
    case "text":
      return node.text;
    case "class":
      return source.pick(node.choices);
    case "alt":
      return source
        .pick(node.branches)
        .map((child) => emit(child, source, size))
        .join("");
    case "repeat": {
      const count = source.int(node.min, Math.max(node.min, Math.min(node.max, node.min + size)));
      let out = "";
      for (let i = 0; i < count; i++) out += emit(node.node, source, size);
      return out;
    }
  }
}

class Parser {
  #at = 0;
  readonly #source: string;
  readonly #flags: string;
  readonly #pattern: RegExp;

  constructor(pattern: RegExp, flags: string) {
    this.#pattern = pattern;
    this.#source = pattern.source;
    this.#flags = flags;
  }

  parse(): { root: Node; anchoredStart: boolean; anchoredEnd: boolean } {
    const anchoredStart = this.#source.startsWith("^");
    if (anchoredStart) this.#at = 1;
    const root = this.#alternation();
    if (this.#at < this.#source.length) this.#fail(`unexpected ${this.#source[this.#at]}`);
    const branches = root.kind === "alt" ? root.branches : [[root]];
    const anchoredEnd = branches.every((branch) => branch.at(-1) === END);
    return { root: stripEnd(root), anchoredStart, anchoredEnd };
  }

  #alternation(): Node {
    const branches: Array<Array<Node>> = [this.#sequence()];
    while (this.#peek() === "|") {
      this.#at++;
      branches.push(this.#sequence());
    }
    return branches.length === 1 && branches[0]!.length === 1
      ? branches[0]![0]!
      : { kind: "alt", branches };
  }

  #sequence(): Array<Node> {
    const items: Array<Node> = [];
    for (let c = this.#peek(); c !== undefined && c !== "|" && c !== ")"; c = this.#peek()) {
      // An assertion matches no characters, so a quantifier on it is consumed and dropped.
      const atom = this.#atom();
      const quantified = this.#quantified(atom ?? EMPTY);
      if (atom !== undefined) items.push(quantified);
    }
    return items;
  }

  #quantified(atom: Node): Node {
    const c = this.#peek();
    let bounds: [number, number] | undefined;
    if (c === "*") bounds = [0, UNBOUNDED];
    else if (c === "+") bounds = [1, UNBOUNDED];
    else if (c === "?") bounds = [0, 1];
    else if (c === "{") {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(this.#source.slice(this.#at));
      if (match !== null) {
        const min = Number(match[1]);
        const max =
          match[2] === undefined ? min : match[3] === "" ? min + UNBOUNDED : Number(match[3]);
        this.#at += match[0].length - 1;
        bounds = [min, max];
      }
    }
    if (bounds === undefined) return atom;
    this.#at++;
    if (this.#peek() === "?") this.#at++;
    return { kind: "repeat", node: atom, min: bounds[0], max: bounds[1] };
  }

  // An atom, or undefined for one that matches no characters (an assertion).
  #atom(): Node | undefined {
    const c = this.#source[this.#at]!;
    if (c === "(") return this.#group();
    if (c === "[") return this.#class();
    if (c === "\\") return this.#escape();
    this.#at++;
    if (c === ".") return this.#classOf(this.#flags.includes("s") ? "[^]" : ".");
    if (c === "^") this.#fail("^ is supported only at the start of the pattern");
    if (c === "$") return END;
    return { kind: "text", text: c };
  }

  #group(): Node | undefined {
    const rest = this.#source.slice(this.#at);
    const lookaround = /^\(\?<?[=!]/.exec(rest);
    const prefix = lookaround?.[0] ?? /^\((?:\?:|\?<[A-Za-z_$][\w$]*>)?/.exec(rest)![0];
    this.#at += prefix.length;
    const inner = this.#alternation();
    if (this.#peek() !== ")") this.#fail("unclosed group");
    this.#at++;
    return lookaround === null ? inner : undefined;
  }

  #class(): Node {
    const start = this.#at;
    this.#at++;
    if (this.#peek() === "^") this.#at++;
    if (this.#peek() === "]") this.#at++;
    while (this.#peek() !== "]") {
      if (this.#peek() === undefined) this.#fail("unclosed character class");
      if (this.#peek() === "\\") this.#at++;
      this.#at++;
    }
    this.#at++;
    const body = this.#source.slice(start, this.#at);
    return this.#classOf(body, rangesIn(body));
  }

  #escape(): Node | undefined {
    const rest = this.#source.slice(this.#at);
    const property = /^\\[pP]\{[^}]+\}/.exec(rest);
    if (property !== null) {
      this.#at += property[0].length;
      return this.#classOf(property[0]);
    }
    const c = rest[1];
    if (c === undefined) this.#fail("trailing backslash");
    this.#at += 2;
    if ("dDsSwW".includes(c!)) return this.#classOf(`\\${c}`);
    if (c === "b" || c === "B") return undefined;
    if (/[1-9]/.test(c!) || c === "k") this.#fail("backreferences are not supported");
    const coded = /^\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/.exec(rest);
    if (coded !== null) {
      this.#at += coded[0].length - 2;
      return {
        kind: "text",
        text: String.fromCodePoint(parseInt(coded[1] ?? coded[2] ?? coded[3]!, 16)),
      };
    }
    const named: Record<string, string> = {
      n: "\n",
      t: "\t",
      r: "\r",
      v: "\v",
      f: "\f",
      "0": "\0",
    };
    return { kind: "text", text: named[c!] ?? c! };
  }

  #classOf(body: string, extra: ReadonlyArray<string> = []): Node {
    const member = new RegExp(`^${body}$`, this.#flags.replace("m", ""));
    const choices = [...new Set([...ALPHABET, ...extra])].filter((ch) => member.test(ch));
    if (choices.length === 0) this.#fail(`no character scree knows matches ${body}`);
    return { kind: "class", choices };
  }

  #peek(): string | undefined {
    return this.#source[this.#at];
  }

  #fail(why: string): never {
    throw new Error(`scree: regex ${this.#pattern}: ${why}, at offset ${this.#at}`);
  }
}

const END: Node = { kind: "text", text: "" };
const EMPTY: Node = { kind: "text", text: "" };

function stripEnd(node: Node): Node {
  if (node === END) return { kind: "text", text: "" };
  if (node.kind !== "alt") return node;
  return {
    kind: "alt",
    branches: node.branches.map((branch) => branch.filter((child) => child !== END)),
  };
}

// The characters a class names outright, and every character of each range up to 256 wide, so a
// class like [0-9a-f] or [α-ω] can draw all of its members, not only the ones in ALPHABET.
function rangesIn(body: string): Array<string> {
  const chars: Array<string> = [];
  const points = Array.from(body.replace(/\\[pPdDsSwW](\{[^}]*\})?/g, ""));
  for (let i = 0; i < points.length; i++) {
    const from = points[i]!.codePointAt(0)!;
    if (points[i + 1] === "-" && points[i + 2] !== undefined && points[i + 2] !== "]") {
      const to = points[i + 2]!.codePointAt(0)!;
      for (let point = from; point <= to && point - from < 256; point++) {
        chars.push(String.fromCodePoint(point));
      }
      i += 2;
    } else chars.push(points[i]!);
  }
  return chars;
}
