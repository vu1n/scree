import { expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Outcome } from "../src/cli.ts";

const root = join(import.meta.dir, "..");
const fixtures = join(root, "fixtures", "cli");

async function run(
  config: Record<string, unknown>,
): Promise<{ code: number; outcomes: Array<Outcome>; stderr: string }> {
  const file = join(mkdtempSync(join(tmpdir(), "scree-cli-")), "scree.json");
  writeFileSync(file, JSON.stringify({ tests: 40, maxSize: 10, seed: 3, ...config }));
  const child = Bun.spawn(
    [process.execPath, join(root, "src", "cli.ts"), "check", "--json", "--config", file],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, outcomes: stdout === "" ? [] : (JSON.parse(stdout) as Array<Outcome>), stderr };
}

it("verifies every exported generator and schema, with repairs from the overrides module", async () => {
  const { code, outcomes } = await run({
    modules: [join(fixtures, "subjects.ts")],
    overrides: join(fixtures, "repairs.ts"),
  });
  expect(outcomes.map(({ subject, status }) => [subject.split(":").at(-1), status])).toEqual([
    ["digits", "ok"],
    ["Pair", "ok"],
  ]);
  expect(code).toBe(0);

  const unrepaired = await run({ modules: [join(fixtures, "subjects.ts")] });
  expect(unrepaired.outcomes[1]).toMatchObject({ status: "undrawable" });
  expect(unrepaired.outcomes[1]!.message).toContain("scree: Pair: no value in 100 draws");
  expect(unrepaired.code).toBe(2);
});

it("tells a schema scree cannot draw for from a generator that breaks a law", async () => {
  const { code, outcomes } = await run({ modules: [join(fixtures, "broken.ts")] });
  expect(outcomes.map(({ subject, status }) => [subject.split(":").at(-1), status])).toEqual([
    ["growing", "broken"],
    ["Unsatisfiable", "undrawable"],
  ]);
  expect(outcomes[0]!.message).toContain("law broken: a shrink candidate is strictly smaller");
  expect(outcomes[0]!.replay).toMatch(/^\d+:\d+$/);
  expect(outcomes[1]!.message).toContain("scree: array needs 0 <= min <= max, got 3, 2");
  expect(code).toBe(2);
});

it("exits 1 when a law breaks and nothing is undrawable", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "scree-cli-")), "growing.ts");
  writeFileSync(file, `export { growing } from ${JSON.stringify(join(fixtures, "broken.ts"))};\n`);
  const { code, outcomes } = await run({ modules: [file] });
  expect(outcomes.map((outcome) => outcome.status)).toEqual(["broken"]);
  expect(code).toBe(1);
});

it("refuses a config it cannot use, naming the file and field", async () => {
  const { code, stderr } = await run({ modules: [] });
  expect(code).toBe(2);
  expect(stderr).toContain('"modules" must be a non-empty list of paths');
});
