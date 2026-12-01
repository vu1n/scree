// Preload for bun test: `bun test --preload scree/bun` with SCREE_INCLUDE set to a
// regular expression over the absolute paths to instrument. SCREE_REPORT names a JSON file that
// gets the run's coverage after the last test, and SCREE_HTML a page of the sources marked with it.
import { plugin } from "bun";
import { afterAll } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";

import { html, instrumentFile, report } from "./coverage.ts";

const include = process.env.SCREE_INCLUDE;
if (include === undefined || include === "") {
  throw new Error("scree: set SCREE_INCLUDE to a regular expression over the files to instrument");
}

plugin({
  name: "scree",
  setup(build) {
    build.onLoad({ filter: new RegExp(include) }, ({ path }) => ({
      contents: instrumentFile(path, readFileSync(path, "utf8")),
      loader: path.endsWith(".tsx") ? "tsx" : "ts",
    }));
  },
});

const out = process.env.SCREE_REPORT;
const page = process.env.SCREE_HTML;
// bun test fires no process "exit" event; a global afterAll in a preload runs once, at the end.
afterAll(() => {
  if (out !== undefined && out !== "") writeFileSync(out, `${JSON.stringify(report(), null, 2)}\n`);
  if (page !== undefined && page !== "") writeFileSync(page, html());
});
