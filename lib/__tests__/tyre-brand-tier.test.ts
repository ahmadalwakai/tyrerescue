import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isBudgetBrand, tierForNewTyreBrand } from '@/lib/inventory/tyre-brand-tier';
import { classifyTyre } from '@/lib/budget-inventory';

describe('the tier a new tyre gets from its brand', () => {
  // The spellings found on production tyres that were saved as mid-range.
  it.each([
    'Budget', 'budget', ' BUDGET ', 'B', 'b', 'BU', 'Budg', 'BUDG', 'BudG', 'Bud', 'budge', 'B.', 'Budget.',
    'Bu-dget', 'B/U', 'b u d g e t',
  ])(
    'counts "%s" as the budget brand',
    (brand) => {
      expect(isBudgetBrand(brand)).toBe(true);
      expect(tierForNewTyreBrand(brand)).toBe('budget');
    },
  );

  it.each([
    'Midrange', 'Goodyear', 'Bridgestone', 'bridgestone', 'BFGoodrich', 'B Goodrich', 'Barum', 'Continental+',
    'KUMHO', 'premium', 'Budget Plus', 'Budgets', 'Not available', 'Unbranded', 'TR', 'CON', '', '   ', '123', '-',
    // A number, a plus sign or any other character makes it a different product.
    'B+', 'Budget+', 'Budget 2', 'B1', '2B', 'B\u00e9', 'B*', 'Budget XL', 'Budget tyres', 'B Tyres', 'Buget',
  ])('keeps "%s" mid-range, as before', (brand) => {
    expect(isBudgetBrand(brand)).toBe(false);
    expect(tierForNewTyreBrand(brand)).toBe('mid');
  });

  it('treats a missing brand as not budget', () => {
    expect(isBudgetBrand(null)).toBe(false);
    expect(isBudgetBrand(undefined)).toBe(false);
    expect(tierForNewTyreBrand(undefined)).toBe('mid');
  });

  it('classes a shortened budget brand as available now once it is in stock', () => {
    // The point of the tier: with "mid" this tyre is a special order. Whether it
    // is then offered for an emergency also depends on what each add path saves:
    // see tyre-add-paths-on-shelf.test.ts.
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
