// A Vite plugin, for vitest: `plugins: [scree({ include: /\/src\/.*\.ts$/ })]`, or SCREE_INCLUDE.
// Vite instruments in its own process and vitest runs the code in workers; each instrumented module
// registers its sites in the worker that runs it, so `check` there sees the coverage it searches by.
import { instrumentFile } from "./coverage.ts";

export interface ScreePlugin {
  readonly name: "scree";
  readonly enforce: "pre";
  transform(code: string, id: string): { code: string; map: null } | null;
}

export function scree(options: { readonly include?: RegExp } = {}): ScreePlugin {
  const raw = process.env.SCREE_INCLUDE;
  const include =
    options.include ?? (raw === undefined || raw === "" ? undefined : new RegExp(raw));
  if (include === undefined) {
    throw new Error(
      "scree: pass scree({ include }) or set SCREE_INCLUDE to choose files to instrument",
    );
  }
  return {
    name: "scree",
    enforce: "pre",
    transform(code, id) {
      const path = id.split("?")[0]!;
      if (path.includes("/node_modules/") || !include.test(path)) return null;
      return { code: instrumentFile(path, code), map: null };
    },
  };
}
