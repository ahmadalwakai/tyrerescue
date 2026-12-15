import { describe, expect, it } from 'vitest';
import { normalizeTyreSize } from '@/lib/inventory/tyre-size';
import { parseTyreSizeInput } from '@/lib/tyre-size-input';

// The tyre lookup (lib/quick-book-pricing.ts) matches tyre_products.size_display
// exactly, after normalizeTyreSize. A size the customer typed must reach it in
// the catalogue's form, or "Get price" finds no tyre and staff have to call.
describe('a customer size reaches the tyre lookup in the catalogue form', () => {
  it.each([
    ['205/55R16', '205/55/R16'],
    ['2055516', '205/55/R16'],
    ['205 55 16', '205/55/R16'],
    ['215/65 R16 C', '215/65/R16C'],
  ])('%s', (typed, catalogue) => {
    const parsed = parseTyreSizeInput(typed);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(normalizeTyreSize(parsed.size)).toBe(catalogue);
    // The lookup normalises again: it must not move.
    expect(normalizeTyreSize(normalizeTyreSize(parsed.size))).toBe(catalogue);
  });
});
