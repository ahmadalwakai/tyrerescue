import { describe, expect, it } from 'vitest';
import { generateRefNumber, isBookingRefFormat } from '../utils';

describe('isBookingRefFormat', () => {
  it('accepts every reference the app generates', () => {
    for (let i = 0; i < 200; i += 1) {
      const ref = generateRefNumber();
      expect(isBookingRefFormat(ref), ref).toBe(true);
    }
  });

  it('still accepts the older 5-digit references and partner prefixes', () => {
    expect(isBookingRefFormat('TYR-2026-63413')).toBe(true);
    expect(isBookingRefFormat('  tyr-2026-k7m4px2q ')).toBe(true);
    expect(isBookingRefFormat('DST-2026-123')).toBe(true);
  });

  it('rejects text that is not a reference', () => {
    expect(isBookingRefFormat('')).toBe(false);
    expect(isBookingRefFormat('TYR-2026')).toBe(false);
    expect(isBookingRefFormat('TYR-2026-K7M4PX2Q9')).toBe(false);
    expect(isBookingRefFormat('my booking')).toBe(false);
  });
});
