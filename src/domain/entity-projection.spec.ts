import { describe, expect, it } from 'vitest';
import { isLikelyEntityActorLabel } from './entity-projection';

describe('entity actor projection', () => {
  it('keeps institutions and actor groups while excluding clauses and concepts', () => {
    expect(isLikelyEntityActorLabel('Bank Indonesia')).toBe(true);
    expect(isLikelyEntityActorLabel('Bank Umum, BPR, dan BPRS')).toBe(true);
    expect(isLikelyEntityActorLabel('Penyelenggara yang belum siap pada akhir masa transisi')).toBe(true);
    expect(isLikelyEntityActorLabel('Insiden Siber')).toBe(false);
    expect(isLikelyEntityActorLabel('Portal Terpadu')).toBe(false);
    expect(isLikelyEntityActorLabel('Kegagalan Pelindungan Data Pribadi')).toBe(false);
    expect(isLikelyEntityActorLabel('Dalam hal gangguan Portal Terpadu, Penyelenggara dapat melapor dan')).toBe(false);
  });
});
