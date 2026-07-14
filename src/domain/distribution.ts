import type { Distribution } from './model';

export interface RandomSource {
  next(): number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error('Nilai numerik harus finite.');
  }
  return Math.min(1, Math.max(0, value));
}

export function assertDistribution(distribution: Distribution): void {
  if (distribution.type === 'fixed') {
    assertUnit(distribution.value, 'fixed.value');
    return;
  }

  if (distribution.type === 'uniform') {
    assertUnit(distribution.min, 'uniform.min');
    assertUnit(distribution.max, 'uniform.max');
    if (distribution.min > distribution.max) {
      throw new Error('uniform.min tidak boleh lebih besar dari uniform.max.');
    }
    return;
  }

  if (distribution.type === 'triangular') {
    assertUnit(distribution.min, 'triangular.min');
    assertUnit(distribution.mode, 'triangular.mode');
    assertUnit(distribution.max, 'triangular.max');
    if (distribution.min > distribution.mode || distribution.mode > distribution.max) {
      throw new Error('Distribusi triangular harus memenuhi min <= mode <= max.');
    }
    return;
  }

  if (distribution.values.length === 0) {
    throw new Error('Distribusi categorical harus memiliki paling sedikit satu nilai.');
  }
  let sum = 0;
  for (const option of distribution.values) {
    assertUnit(option.value, 'categorical.value');
    if (!Number.isFinite(option.probability) || option.probability < 0) {
      throw new Error('Probabilitas categorical tidak boleh negatif.');
    }
    sum += option.probability;
  }
  if (Math.abs(sum - 1) > 1e-9) {
    throw new Error('Jumlah probabilitas categorical harus sama dengan 1.');
  }
}

export function sampleDistribution(distribution: Distribution, random: RandomSource): number {
  assertDistribution(distribution);
  if (distribution.type === 'fixed') {
    return distribution.value;
  }

  const u = random.next();
  if (distribution.type === 'uniform') {
    return distribution.min + (distribution.max - distribution.min) * u;
  }

  if (distribution.type === 'triangular') {
    if (distribution.min === distribution.max) {
      return distribution.min;
    }
    const width = distribution.max - distribution.min;
    const split = (distribution.mode - distribution.min) / width;
    return u < split
      ? distribution.min + Math.sqrt(u * width * (distribution.mode - distribution.min))
      : distribution.max - Math.sqrt((1 - u) * width * (distribution.max - distribution.mode));
  }

  let cumulative = 0;
  for (const option of distribution.values) {
    cumulative += option.probability;
    if (u <= cumulative) {
      return option.value;
    }
  }
  return distribution.values[distribution.values.length - 1]!.value;
}

export function distributionMode(distribution: Distribution): number {
  assertDistribution(distribution);
  switch (distribution.type) {
    case 'fixed':
      return distribution.value;
    case 'uniform':
      return (distribution.min + distribution.max) / 2;
    case 'triangular':
      return distribution.mode;
    case 'categorical':
      return distribution.values.reduce((best, candidate) =>
        candidate.probability > best.probability ? candidate : best,
      ).value;
  }
}

function assertUnit(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} harus berada pada rentang 0 sampai 1.`);
  }
}
