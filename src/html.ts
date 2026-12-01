import { relative } from "node:path";

import type { Site } from "./instrument.ts";

export interface Marked extends Site {
  readonly reached: boolean;
}

// One static page: each instrumented file's source, worst covered first, with every line that holds
// a site marked reached or not, and the unreached sites' labels on hover.
export function renderCoverage(
  sites: ReadonlyArray<Marked>,
  read: (file: string) => string,
): string {
  const files = new Map<string, Array<Marked>>();
  for (const site of sites) {
    const list = files.get(site.file) ?? [];
    list.push(site);
    files.set(site.file, list);
  }
  const missed = (list: ReadonlyArray<Marked>) => list.filter((site) => !site.reached).length;
  const ordered = [...files].sort(([a, x], [b, y]) => missed(y) - missed(x) || a.localeCompare(b));
  const reached = sites.filter((site) => site.reached).length;
  const sections = ordered.map(([file, list]) => section(file, list, read(file)));
  const index = ordered
    .map(([file, list]) => {
      const name = escape(relative(process.cwd(), file));
      return `<li><a href="#${anchor(file)}">${name}</a> <span class="n">${list.length - missed(list)} of ${list.length}</span></li>`;
    })
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>scree coverage</title>
<style>
:root { color-scheme: light dark; --bg: #fbfaf8; --fg: #1f1d1a; --muted: #6f6a62; --hit: #e3f1e6; --miss: #f8e1dc; --rule: #e4e0d8; }
@media (prefers-color-scheme: dark) { :root { --bg: #171614; --fg: #ece8e1; --muted: #9a948a; --hit: #1d3324; --miss: #43221c; --rule: #2d2a26; } }
body { margin: 0; padding: 24px 16px; background: var(--bg); color: var(--fg); font: 14px/1.5 system-ui, sans-serif; }
h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 15px; margin: 32px 0 8px; }
.n { color: var(--muted); } a { color: inherit; }
pre { margin: 0; overflow-x: auto; border: 1px solid var(--rule); border-radius: 6px; font: 12px/1.45 ui-monospace, monospace; }
pre span { display: block; padding: 0 8px; white-space: pre; }
pre span::before { content: attr(data-line); display: inline-block; width: 4ch; margin-right: 12px; color: var(--muted); text-align: right; }
.hit { background: var(--hit); } .miss { background: var(--miss); }
</style>
</head>
<body>
<h1>scree coverage</h1>
<p class="n">${reached} of ${sites.length} sites reached. Red lines hold a site no case reached; hover for which.</p>
<ul>${index}</ul>
${sections.join("\n")}
</body>
</html>
`;
}

function section(file: string, sites: ReadonlyArray<Marked>, source: string): string {
  const byLine = new Map<number, Array<Marked>>();
  for (const site of sites) {
    const list = byLine.get(site.line) ?? [];
    list.push(site);
    byLine.set(site.line, list);
  }
  const lines = source.split("\n").map((text, i) => {
    const here = byLine.get(i + 1);
    const misses = here?.filter((site) => !site.reached) ?? [];
    const attrs =
      here === undefined
        ? ""
        : misses.length > 0
          ? ` class="miss" title="${escape(misses.map((site) => site.label).join("; "))}"`
          : ` class="hit"`;
    return `<span data-line="${i + 1}"${attrs}>${escape(text)}</span>`;
  });
  const reached = sites.filter((site) => site.reached).length;
  return `<h2 id="${anchor(file)}">${escape(relative(process.cwd(), file))} <span class="n">${reached} of ${sites.length}</span></h2>
<pre>${lines.join("")}</pre>`;
}

function anchor(file: string): string {
  return `f-${file.replace(/[^\w]+/g, "-")}`;
}

function escape(text: string): string {
  return text.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );
}
