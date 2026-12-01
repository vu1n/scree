// Runs code a Vite plugin instrumented in another process, the way a vitest worker does: scree's
// coverage module is never loaded here, so the code's own header must set up the counters.
const [file] = process.argv.slice(2);
const { grade } = (await import(file!)) as { grade: (score: number) => string };
grade(95);
const state = globalThis.__screeState!;
const reached = state.sites.flatMap((site, i) =>
  site !== undefined && state.counters[i]! > 0 ? [site.label] : [],
);
console.log(JSON.stringify({ reached, hosted: state.hosted }));
export {};
