import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isBudgetBrand, tierForNewTyreBrand } from '@/lib/inventory/tyre-brand-tier';
import { classifyTyre } from '@/lib/budget-inventory';

describe('the tier a new tyre gets from its brand', () => {
  // The spellings found on production tyres that were saved as mid-range.
  it.each(['Budget', 'budget', ' BUDGET ', 'B', 'b', 'BU', 'Budg', 'BUDG', 'BudG', 'Bud', 'budge', 'B.', 'Budget.'])(
    'counts "%s" as the budget brand',
    (brand) => {
      expect(isBudgetBrand(brand)).toBe(true);
      expect(tierForNewTyreBrand(brand)).toBe('budget');
    },
  );

  it.each([
    'Midrange', 'Goodyear', 'Bridgestone', 'bridgestone', 'BFGoodrich', 'B Goodrich', 'Barum', 'Continental+',
    'KUMHO', 'premium', 'Budget Plus', 'Budgets', 'Not available', 'Unbranded', 'TR', 'CON', '', '   ', '123', '-',
  ])('keeps "%s" mid-range, as before', (brand) => {
    expect(isBudgetBrand(brand)).toBe(false);
    expect(tierForNewTyreBrand(brand)).toBe('mid');
  });

  it('treats a missing brand as not budget', () => {
    expect(isBudgetBrand(null)).toBe(false);
    expect(isBudgetBrand(undefined)).toBe(false);
    expect(tierForNewTyreBrand(undefined)).toBe('mid');
  });

  it('makes a shortened budget brand fit for an emergency once it is in stock', () => {
    // The point of the tier: with "mid" this tyre is a special order.
    expect(classifyTyre('265/30/R20', 2, 'summer', tierForNewTyreBrand('B')).isImmediateAvailable).toBe(true);
    expect(classifyTyre('265/30/R20', 2, 'summer', 'mid').isImmediateAvailable).toBe(false);
  });
});

describe('every way of adding a tyre uses the same rule', () => {
  const root = join(__dirname, '..', '..');
  const read = (path: string) => readFileSync(join(root, path), 'utf8');

  it.each([
    'lib/stock/create-city-tyre.ts',
    'app/api/admin/stock/route.ts',
    'app/api/mobile/admin/stock/route.ts',
    'app/api/mobile/admin/stock/bulk/route.ts',
  ])('%s', (path) => {
    const source = read(path);
    expect(source).toContain('tierForNewTyreBrand(');
    // The old rules: only the exact word, or mid-range whatever the brand.
    expect(source).not.toMatch(/=== 'budget' \? 'budget' : 'mid'/);
    expect(source).not.toMatch(/tier: 'mid'/);
  });
});
