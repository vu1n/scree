import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Report } from "../src/coverage.ts";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "scree-hunt-"));

async function spawn(args: ReadonlyArray<string>, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { code, stdout };
}

async function hunt(letters: string): Promise<string> {
  const file = join(dir, `${letters}.json`);
  await spawn(["test", "--preload", "./src/bun.ts", "./fixtures/hunt.test.ts"], {
    SCREE_INCLUDE: "/fixtures/maze\\.ts$",
    SCREE_REPORT: file,
    HUNT_LETTERS: letters,
  });
  return file;
}

it("prints the playbook", async () => {
  const { code, stdout } = await spawn(["./src/cli.ts", "guide"]);
  expect(code).toBe(0);
  expect(stdout).toStartWith("# Hunting bugs with scree");
  expect(stdout).toContain("scree gain baseline.json run.json");
});

it("reports the gaps a run left, and scores a better generator by the branches it gained", async () => {
  const narrow = await hunt("abc");
  const wide = await hunt("mazeb");

  const report = JSON.parse(readFileSync(wide, "utf8")) as Report;
  expect(report.properties).toMatchObject([
    { name: "maze", status: "failed", failures: [{ counterexample: "'maze'" }] },
  ]);
  expect(report.functions).toMatchObject([{ function: "maze", sites: 9, reached: 9 }]);

  const gaps = await spawn(["./src/cli.ts", "gaps", narrow]);
  expect(gaps.code).toBe(0);
  expect(gaps.stdout).toContain('property "maze": passed, 3000 tests');
  expect(gaps.stdout).toContain("fixtures/maze.ts maze: 2 of 9");
  expect(gaps.stdout).toContain("line 2: maze: if, then\n    line 3: maze: if, no else");

  const gained = await spawn(["./src/cli.ts", "gain", narrow, wide]);
  expect(gained.code).toBe(0);
  expect(gained.stdout).toStartWith(
    "scree gain: 7 sites newly reached, 0 lost, 1 failures to triage",
  );
  const lost = await spawn(["./src/cli.ts", "gain", wide, narrow]);
  expect(lost.code).toBe(1);
  expect(lost.stdout).toStartWith("scree gain: 0 sites newly reached, 7 lost");
});
