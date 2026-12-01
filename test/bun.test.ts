import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CoverageReport as Report } from "../src/index.ts";

const root = join(import.meta.dir, "..");

it("instruments what the preload names and reports what no test reached", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "scree-")), "report.json");
  const child = Bun.spawn(
    [process.execPath, "test", "--preload", "./src/bun.ts", "./fixtures/host.test.ts"],
    {
      cwd: root,
      env: { ...process.env, SCREE_INCLUDE: "/fixtures/grade\\.ts$", SCREE_REPORT: out },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ code, stderr }).toMatchObject({ code: 0 });
  const report = JSON.parse(readFileSync(out, "utf8")) as Report;
  expect(report.sites).toBe(7);
  expect(report.reached).toBe(5);
  expect(report.unreached[0]).toMatchObject({ line: 2, label: "grade: if, then" });
});

it("refuses to start without SCREE_INCLUDE", async () => {
  const child = Bun.spawn(
    [process.execPath, "test", "--preload", "./src/bun.ts", "./fixtures/host.test.ts"],
    {
      cwd: root,
      env: { ...process.env, SCREE_INCLUDE: "" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code).not.toBe(0);
  expect(stderr).toContain("scree: set SCREE_INCLUDE");
});
