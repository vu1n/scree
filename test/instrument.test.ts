import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { check, gens, instrument } from "../src/index.ts";

const PROGRAMS = [
  "function f(x, y) { if (x > y) return x; return y; }",
  "function f(x, y) { if (x > 0) if (y > 0) return 1; else return 2; return 3; }",
  "function f(x, y) { if (x) { y++; } else if (y) { x++; } else x--; return x + y; }",
  "function f(x, y) { return x > y ? x : y > 0 ? y : -y; }",
  "function f(x, y) { return (x && y) || (x ?? 7); }",
  "function f(x, y) { let a = x; a ||= y; a &&= a + 1; return a; }",
  "function f(x, y) { switch (x % 3) { case 0: case 1: return y; default: return -y; } }",
  "function f(x, y) { let t = 0; for (let i = 0; i < (x & 7); i++) t += y; while (t > 50) t -= 7; do t++; while (t < 0); return t; }",
  "function f(x, y) { const g = (a) => ({ a }); const h = (a) => { return a * 2; }; return g(x).a + h(y); }",
  "function f(x, y) { try { if (x > 3) throw new Error('e'); return y; } catch { return -1; } }",
  "function f(x: number, y: number): number { const k = <T,>(v: T): T => v; return k(x) - y; }",
];

let saved: Uint32Array | undefined;
beforeEach(() => {
  saved = globalThis.__scree;
  globalThis.__scree = new Uint32Array(256);
});
afterEach(() => {
  globalThis.__scree = saved;
});

type F = (x: number, y: number) => unknown;
const dir = mkdtempSync(join(tmpdir(), "scree-"));
let loaded = 0;
const load = async (code: string): Promise<F> => {
  const path = join(dir, `p${++loaded}.ts`);
  writeFileSync(path, code);
  return ((await import(path)) as { f: F }).f;
};

describe("instrument", () => {
  it("keeps what every program returns", async () => {
    for (const program of PROGRAMS) {
      const original = await load(`export ${program}`);
      const instrumented = await load(instrument(`export ${program}`, "p.ts", 0).code);
      await check(
        `instrumenting keeps the result of ${program}`,
        gens.tuple(gens.integer(-9, 9), gens.integer(-9, 9)),
        ([x, y]) => {
          expect(instrumented(x, y)).toEqual(original(x, y));
        },
        { tests: 200, regressions: false },
      );
    }
  });

  it("keeps every line where it was", () => {
    const source = "function f(x) {\n  if (x)\n    return 1;\n  return x ? 2 : 3;\n}\n";
    const { code, sites } = instrument(source, "p.ts", 0);
    expect(code.split("\n").length).toBe(source.split("\n").length);
    expect(sites.map((s) => [s.kind, s.line])).toEqual([
      ["branch", 3],
      ["branch", 2],
      ["branch", 4],
      ["branch", 4],
      ["function", 1],
    ]);
  });

  it("counts the arm each call takes", async () => {
    const { code, sites } = instrument(
      "export function f(x, y) { if (x > y) return x; return y; }",
      "p.ts",
      900_000,
    );
    const f = await load(code);
    f(2, 1);
    const counters = globalThis.__scree!;
    const count = (label: string) => counters[900_000 + sites.findIndex((s) => s.label === label)];
    expect(count("f: if, then")).toBe(1);
    expect(count("f: if, no else")).toBe(0);
    f(1, 2);
    expect(count("f: if, no else")).toBe(1);
    expect(count("f")).toBe(2);
  });

  it("starts numbering at the base it is given", () => {
    const { code } = instrument("const g = () => 1;", "p.ts", 40);
    expect(code).toContain("globalThis.__scree[40]++");
  });

  it("registers its own sites when it runs, after any shebang, on the same lines", async () => {
    const source = "#!/usr/bin/env node\nexport const h = (x) => (x ? 1 : 2);\n";
    const { code } = instrument(source, "/tmp/h.ts", 800_000);
    expect(code.split("\n")).toHaveLength(source.split("\n").length);
    expect(code.startsWith("#!/usr/bin/env node\n((s, b, f, t) =>")).toBe(true);
    const path = join(dir, "h.ts");
    writeFileSync(path, code);
    await import(path);
    expect(globalThis.__screeState!.sites[800_000]).toMatchObject({ file: "/tmp/h.ts", line: 2 });
    expect(globalThis.__screeState!.hosted).toBeUndefined();
  });

  it("refuses a file it cannot parse", () => {
    expect(() => instrument("function (", "bad.ts", 0)).toThrow("scree: cannot instrument bad.ts");
  });
});
