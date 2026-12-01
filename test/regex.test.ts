import { describe, expect, it } from "bun:test";

import { gens, Source, verify } from "../src/index.ts";

const PATTERNS: ReadonlyArray<RegExp> = [
  /^[a-z0-9][a-z0-9_-]{0,31}$/u,
  /^[a-z0-9][a-z0-9_-]{0,31}(#[1-9][0-9]{0,8})?$/u,
  /^github:[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u,
  /^(?!\s)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*(?<!\s)$/u,
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u,
  /^(?!(?:latest|current)$)\S+$/u,
  /^nnc1\.[A-Za-z0-9_-]{43}$/u,
  /^(?:\*|[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}\*?)$/u,
  /^https?:\/\/\S+$/u,
  /\S/u,
  /^sha256:[0-9a-f]{64}$/u,
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u,
  /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u,
  /^@[a-z0-9][a-z0-9_-]{0,31}$/u,
  /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/[1-9]\d*$/u,
  /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/u,
  /^[A-Za-z][A-Za-z0-9_+/-]*$/u,
  /^[α-ω]{2,3}$/u,
  /^(?<word>[a-c]+)\b-x?$/i,
  /^\u{1F600}|\u0041$/u,
  /^a.b$/su,
];

describe("regex", () => {
  for (const pattern of PATTERNS) {
    it(`keeps the generator laws for ${pattern}`, async () => {
      await verify(gens.regex(pattern), { tests: 300, maxSize: 40, seed: 5 });
    });
  }

  it("draws characters from beyond ASCII where a class allows them", () => {
    const drawn = new Set<string>();
    const name = gens.regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
    for (let i = 0; i < 200; i++) for (const c of name.draw(Source.of(3, i), 20)) drawn.add(c);
    expect([...drawn].some((c) => c.codePointAt(0)! > 0x7f)).toBe(true);
    expect([...drawn].some((c) => /\p{Cf}/u.test(c))).toBe(false);
  });

  it("shrinks toward the shortest match", () => {
    const repo = gens.regex(/^github:[a-z]{1,39}\/[a-z]{1,100}$/u);
    let value = repo.draw(Source.of(1, 30), 30);
    for (
      let next = [...repo.shrink(value)][0];
      next !== undefined;
      next = [...repo.shrink(value)][0]
    ) {
      value = next;
    }
    expect(value).toMatch(/^github:[a-z]\/[a-z]$/);
  });

  it("refuses what it cannot draw, naming the pattern", () => {
    expect(() => gens.regex(/^(a)\1$/)).toThrow(
      "scree: regex /^(a)\\1$/: backreferences are not supported",
    );
    expect(() => gens.regex(/^[\p{Cs}]$/u)).toThrow("no character scree knows matches");
    expect(() => gens.regex(/a^b/)).toThrow("^ is supported only at the start of the pattern");
    expect(() => gens.regex(/^(?=b)a$/).draw(Source.of(1, 0), 3)).toThrow(
      "scree: regex /^(?=b)a$/: no draw matched in 100 tries",
    );
  });
});
