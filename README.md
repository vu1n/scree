# scree

Property-based testing for TypeScript, built for coding agents. Agents write the generators,
shrinkers and mutators, and scree verifies them. Every failure replays exactly from its seed, and
coverage measured per test case shows the agent where to aim the next generator.

The work is in progress. The first part to land is coverage per test case under `bun test`.

## Coverage per case

Preload scree and name the files to instrument with a regular expression over their absolute paths:

```sh
SCREE_INCLUDE='/src/.*\.ts$' SCREE_REPORT=coverage.json bun test --preload scree/bun
```

Inside a test, `measure(run)` runs one case with fresh counters and returns the sites it reached
(`hit`) and the ones no earlier case reached (`novel`). `report()` lists every site never reached,
with its file, line and label (`grade: if, then`). Instrumenting adds no line breaks, so stack
traces keep their line numbers.

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.
