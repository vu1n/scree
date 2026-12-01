// A seeded random source. Every value scree draws comes from one, so a case is a pure function of
// (seed, iteration) and replays exactly: nothing in scree reads Math.random or the clock to draw.
export class Source {
  #s0: number;
  #s1: number;
  #s2: number;
  #s3: number;

  private constructor(next: () => number) {
    this.#s0 = next();
    this.#s1 = next();
    this.#s2 = next();
    this.#s3 = next();
  }

  // Each iteration gets a source of its own, so replaying one case never replays the ones before it.
  static of(seed: number, iteration: number): Source {
    const outer = splitmix32(seed);
    const key = outer();
    return new Source(splitmix32((key + Math.imul(iteration, 0x9e3779b9)) >>> 0));
  }

  // An independent copy at the same point in the sequence.
  clone(): Source {
    const state = [this.#s0, this.#s1, this.#s2, this.#s3];
    return new Source(() => state.shift()!);
  }

  state(): ReadonlyArray<number> {
    return [this.#s0, this.#s1, this.#s2, this.#s3];
  }

  // xoshiro128**
  u32(): number {
    const result = Math.imul(rotl(Math.imul(this.#s1, 5), 7), 9) >>> 0;
    const t = this.#s1 << 9;
    this.#s2 ^= this.#s0;
    this.#s3 ^= this.#s1;
    this.#s1 ^= this.#s2;
    this.#s0 ^= this.#s3;
    this.#s2 ^= t;
    this.#s3 = rotl(this.#s3, 11);
    return result;
  }

  // Uniform in [0, 1), with 53 bits.
  float(): number {
    return ((this.u32() >>> 5) * 67108864 + (this.u32() >>> 6)) / 9007199254740992;
  }

  // Uniform in [lo, hi], both included; unbiased, by rejection.
  int(lo: number, hi: number): number {
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo > hi) {
      throw new RangeError(`scree: Source.int needs safe integers lo <= hi, got ${lo}, ${hi}`);
    }
    const span = hi - lo + 1;
    if (span <= 0x100000000) {
      const limit = 0x100000000 - (0x100000000 % span);
      let x = this.u32();
      while (x >= limit) x = this.u32();
      return lo + (x % span);
    }
    if (span <= 9007199254740992) {
      const limit = 9007199254740992 - (9007199254740992 % span);
      let x = this.#u53();
      while (x >= limit) x = this.#u53();
      return lo + (x % span);
    }
    // Wider than 2^53, which only the whole safe range is: an offset in [0, 2^54) built from a bit
    // and 53 more, kept when it lands in range. Any sum past hi is rejected before precision matters.
    for (;;) {
      const x = (this.u32() & 1 ? lo + 9007199254740992 : lo) + this.#u53();
      if (x <= hi) return x;
    }
  }

  bool(p = 0.5): boolean {
    return this.float() < p;
  }

  pick<T>(values: ReadonlyArray<T>): T {
    if (values.length === 0) throw new RangeError("scree: Source.pick needs at least one value");
    return values[this.int(0, values.length - 1)] as T;
  }

  #u53(): number {
    return (this.u32() >>> 11) * 4294967296 + this.u32();
  }
}

export function randomSeed(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]!;
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}

function splitmix32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x9e3779b9) >>> 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t ^= t >>> 15;
    t = Math.imul(t, 0x735a2d97);
    return (t ^ (t >>> 15)) >>> 0;
  };
}
