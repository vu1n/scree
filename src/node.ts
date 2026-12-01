// Host for Node: `node --import scree/node` with SCREE_INCLUDE set to a regular expression over the
// absolute paths to instrument. SCREE_REPORT and SCREE_HTML name files that get the run's coverage
// as JSON and as a page when the process exits.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

import { html, instrumentFile, report } from "./coverage.ts";

const include = process.env.SCREE_INCLUDE;
if (include === undefined || include === "") {
  throw new Error("scree: set SCREE_INCLUDE to a regular expression over the files to instrument");
}
const pattern = new RegExp(include);

// registerHooks runs in this thread, so the counters the instrumented code bumps are this
// process's own; module.register's hooks would run in a thread of their own.
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.startsWith("file:") || loaded.source === undefined || loaded.source === null) {
      return loaded;
    }
    const path = fileURLToPath(url);
    if (!pattern.test(path)) return loaded;
    const source =
      typeof loaded.source === "string" ? loaded.source : new TextDecoder().decode(loaded.source);
    return { ...loaded, source: instrumentFile(path, source) };
  },
});

const out = process.env.SCREE_REPORT;
const page = process.env.SCREE_HTML;
process.on("exit", () => {
  if (out !== undefined && out !== "") writeFileSync(out, `${JSON.stringify(report(), null, 2)}\n`);
  if (page !== undefined && page !== "") writeFileSync(page, html());
});
