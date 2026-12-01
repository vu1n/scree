import { it } from "bun:test";

import { explore, gens } from "../src/index.ts";
import { maze } from "./maze.ts";

const paths = gens.string(gens.elements(..."abcdefghmnze"), { max: 8 });

it("walks the maze with coverage off, then on", async () => {
  const results = [];
  for (const coverage of [false, true]) {
    const report = await explore("maze", paths, (path) => maze(path) < 4, {
      seed: 1,
      tests: 3000,
      regressions: false,
      coverage,
    });
    results.push({
      status: report.status,
      tests: report.tests,
      found: report.failures[0]?.counterexample,
      coverage: report.coverage,
    });
  }
  console.log(`MAZE ${JSON.stringify(results)}`);
});
