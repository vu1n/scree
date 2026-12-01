import { expect, it } from "bun:test";

import { active, measure, report } from "../src/index.ts";
import { grade } from "./grade.ts";

it("counts each case on its own", async () => {
  expect(active()).toBe(true);
  const first = await measure(() => grade(95));
  const again = await measure(() => grade(97));
  const other = await measure(() => grade(10));
  expect(first.novel.length).toBeGreaterThan(0);
  expect(again.hit).toEqual(first.hit);
  expect(again.novel).toEqual([]);
  expect(other.hit).not.toEqual(first.hit);
  expect(other.novel.length).toBeGreaterThan(0);
  expect(report().unreached.map((site) => site.label)).toEqual([
    "grade: if, then",
    "grade: ?, then",
  ]);
});
