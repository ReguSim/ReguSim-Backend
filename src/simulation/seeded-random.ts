import type { RandomSource } from '../domain/distribution';

/** Mulberry32 variant. Its small, explicit algorithm is stable across JS runtimes. */
export class SeededRandom implements RandomSource {
  private state: number;

  constructor(readonly seed: number) {
    this.state = normalizeSeed(seed);
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let value = this.state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  }

  nextInt(maxExclusive: number): number {
    if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
      throw new Error('maxExclusive harus berupa integer positif.');
    }
    return Math.floor(this.next() * maxExclusive);
  }
}

export function deriveSeed(baseSeed: number, runIndex: number): number {
  let value = normalizeSeed(baseSeed) ^ Math.imul(runIndex + 1, 0x9e3779b1);
  value ^= value >>> 16;
  value = Math.imul(value, 0x85ebca6b);
  value ^= value >>> 13;
  value = Math.imul(value, 0xc2b2ae35);
  value ^= value >>> 16;
  return normalizeSeed(value);
}

function normalizeSeed(seed: number): number {
  if (!Number.isSafeInteger(seed)) {
    throw new Error('Seed harus berupa safe integer.');
  }
  const normalized = seed >>> 0;
  return normalized === 0 ? 0x6d2b79f5 : normalized;
}
