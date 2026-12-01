import { expect, it } from "bun:test";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

async function run(command: ReadonlyArray<string>) {
  const child = Bun.spawn([...command], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

it("builds a package that node imports and runs as the scree command", async () => {
  expect(await run([process.execPath, "scripts/build.ts"])).toMatchObject({ code: 0 });
  const imported = await run([
    "node",
    "--input-type=module",
    "-e",
    `const { check, gens } = await import("./dist/index.js");
     const report = await check("sums", gens.array(gens.int(0, 9)), (xs) => xs.reduce((a, b) => a + b, 0) >= 0, { regressions: false });
     console.log(report.status, report.tests);`,
  ]);
  expect(imported).toMatchObject({ code: 0, stdout: "passed 100\n" });
  const guide = await run(["node", "dist/cli.js", "guide"]);
  expect(guide.code).toBe(0);
  expect(guide.stdout).toStartWith("# Hunting bugs with scree");
}, 60_000);
