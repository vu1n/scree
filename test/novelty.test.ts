import { expect, it } from "bun:test";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

it("finds by mutating inputs that reached new branches what random draws never reach", async () => {
  const child = Bun.spawn(
    [process.execPath, "test", "--preload", "./src/bun.ts", "./fixtures/maze.test.ts"],
    {
      cwd: root,
      env: { ...process.env, SCREE_INCLUDE: "/fixtures/maze\\.ts$" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(code).toBe(0);
  const [random, novelty] = JSON.parse(/^MAZE (.*)$/m.exec(stdout)![1]!) as Array<{
    status: string;
    tests: number;
    found?: string;
    coverage?: { sites: number; reached: number; discoveries: number };
  }>;
  expect(random).toMatchObject({ status: "passed", tests: 3000 });
  expect(random!.coverage).toBeUndefined();
  expect(novelty).toMatchObject({ status: "failed", found: "maze" });
  expect(novelty!.tests).toBeLessThan(3000);
  expect(novelty!.coverage).toMatchObject({ sites: 9, reached: 9, discoveries: 4 });
});
