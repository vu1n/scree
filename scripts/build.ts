// Builds the npm package into dist/: JavaScript and declarations from src/, the guide, and a
// package.json whose exports point at them. `npm pack ./dist` makes the tarball a user installs.
// The repository's own package.json keeps pointing at src/, for bun and git installs.
import { spawnSync } from "node:child_process";
import { copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const tsc = spawnSync(join(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.build.json"], {
  cwd: root,
  stdio: "inherit",
});
if (tsc.status !== 0) throw new Error(`scree: tsc -p tsconfig.build.json exited ${tsc.status}`);

for (const file of ["README.md", "LICENSE-MIT", "LICENSE-APACHE"]) {
  copyFileSync(join(root, file), join(dist, file));
}
copyFileSync(join(root, "src/guide.md"), join(dist, "guide.md"));

// tsc rewrites relative .ts imports in the JavaScript it emits but not in declarations, and a
// consumer's tsc refuses a .ts import path without allowImportingTsExtensions.
for (const file of readdirSync(dist).filter((name) => name.endsWith(".d.ts"))) {
  const path = join(dist, file);
  writeFileSync(path, readFileSync(path, "utf8").replace(/(from "\.\/[\w-]+)\.ts"/g, '$1.js"'));
}

// The source runs under bun; the built CLI runs under whatever node the user has.
const cli = join(dist, "cli.js");
writeFileSync(cli, readFileSync(cli, "utf8").replace(/^#!.*\n/, "#!/usr/bin/env node\n"));

const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<
  string,
  unknown
>;
const built = (path: string) => {
  const stem = path.replace(/^\.\/src\//, "./").replace(/\.ts$/, "");
  return { types: `${stem}.d.ts`, default: `${stem}.js` };
};
const exports = Object.fromEntries(
  Object.entries(source.exports as Record<string, string>).map(([key, path]) => [key, built(path)]),
);
// What only building scree needs stays out of the package a user installs.
const kept = Object.fromEntries(
  Object.entries(source).filter(
    ([key]) => !["scripts", "devDependencies", "trustedDependencies"].includes(key),
  ),
);
writeFileSync(
  join(dist, "package.json"),
  `${JSON.stringify({ ...kept, bin: { scree: "./cli.js" }, exports }, null, 2)}\n`,
);
