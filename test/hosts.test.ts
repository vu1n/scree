import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CoverageReport as Report } from "../src/index.ts";
import { scree } from "../src/vite.ts";

const root = join(import.meta.dir, "..");
const grade = join(root, "fixtures", "grade.ts");

async function run(command: Array<string>, env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

it("instruments under node --import scree/node and reports at exit", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "scree-")), "report.json");
  const { code, stderr } = await run(
    ["node", "--experimental-strip-types", "--import", "./src/node.ts", "./fixtures/host.node.ts"],
    { SCREE_INCLUDE: "/fixtures/grade\\.ts$", SCREE_REPORT: out },
  );
  expect({ code, stderr: stderr.replace(/^.*ExperimentalWarning.*\n?/gm, "") }).toMatchObject({
    code: 0,
  });
  const report = JSON.parse(readFileSync(out, "utf8")) as Report;
  expect(report).toMatchObject({ sites: 7, reached: 5 });
  expect(report.unreached.map((site) => site.label)).toEqual(["grade: if, then", "grade: ?, then"]);
});

it("instruments through the Vite plugin, and the code counts in a process that never loaded scree", async () => {
  const plugin = scree({ include: /\/fixtures\/grade\.ts$/ });
  expect(plugin.transform("export const x = 1;", "/app/src/x.ts")).toBeNull();
  expect(
    plugin.transform("export const x = 1;", `${root}/node_modules/y/fixtures/grade.ts`),
  ).toBeNull();
  const transformed = plugin.transform(readFileSync(grade, "utf8"), `${grade}?v=3`)!;
  const file = join(mkdtempSync(join(tmpdir(), "scree-")), "grade.ts");
  writeFileSync(file, transformed.code);
  const { code, stdout } = await run([process.execPath, "./fixtures/worker.ts", file]);
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual({
    reached: ["grade: if, no else", "grade: if, then", "grade"],
    hosted: true,
  });
});

it("refuses a Vite plugin with nothing to instrument", () => {
  const saved = process.env.SCREE_INCLUDE;
  delete process.env.SCREE_INCLUDE;
  try {
    expect(() => scree()).toThrow("scree: pass scree({ include })");
  } finally {
    if (saved !== undefined) process.env.SCREE_INCLUDE = saved;
  }
});
