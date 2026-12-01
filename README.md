# scree

Property-based testing for TypeScript, built for coding agents. Agents write the generators,
shrinkers and mutators, and scree verifies them. Every failure replays exactly from its seed, and
coverage measured per test case shows the agent where to aim the next generator.

The work is in progress. The design is being built in phases, starting with per-case coverage under
`bun test`.

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.
