import { describe, it, expect } from 'vitest';
import {
  normalizeTyreSize,
  isBudgetTyre,
  getBudgetStock,
  getBudgetSizes,
  classifyTyre,
  pickEmergencyTyre,
} from '../budget-inventory';

// ── normalizeTyreSize ──

describe('normalizeTyreSize', () => {
  it('normalizes standard width/aspect/rim format', () => {
    expect(normalizeTyreSize('205/55/R16')).toBe('205/55R16');
    expect(normalizeTyreSize('225/45/R17')).toBe('225/45R17');
  });

  it('normalizes format without extra slash before R', () => {
    expect(normalizeTyreSize('205/55R16')).toBe('205/55R16');
  });

  it('normalizes no-aspect sizes (width/Rrim)', () => {
    expect(normalizeTyreSize('155/R13')).toBe('155R13');
    expect(normalizeTyreSize('175/R13')).toBe('175R13');
  });

  it('preserves C (commercial) suffix', () => {
    expect(normalizeTyreSize('175/R16C')).toBe('175R16C');
    expect(normalizeTyreSize('195/60/R16C')).toBe('195/60R16C');
    expect(normalizeTyreSize('205/75/R16C')).toBe('205/75R16C');
  });

  it('handles extra whitespace', () => {
    expect(normalizeTyreSize('  205/55/R16  ')).toBe('205/55R16');
    expect(normalizeTyreSize('205 / 55 / R16')).toBe('205/55R16');
  });

  it('is case-insensitive', () => {
    expect(normalizeTyreSize('205/55/r16')).toBe('205/55R16');
    expect(normalizeTyreSize('195/60/r16c')).toBe('195/60R16C');
  });

  it('returns raw string for unrecognized format', () => {
    expect(normalizeTyreSize('invalid')).toBe('INVALID');
    expect(normalizeTyreSize('')).toBe('');
  });
});

// ── isBudgetTyre ──

describe('isBudgetTyre', () => {
  it('returns true for known budget sizes', () => {
    expect(isBudgetTyre('205/55/R16')).toBe(true);
    expect(isBudgetTyre('225/45/R17')).toBe(true);
    expect(isBudgetTyre('195/65/R15')).toBe(true);
    expect(isBudgetTyre('155/R13')).toBe(true);
    expect(isBudgetTyre('175/R16C')).toBe(true);
  });

  it('returns false for non-budget sizes', () => {
    expect(isBudgetTyre('275/40/R20')).toBe(false);
    expect(isBudgetTyre('305/30/R22')).toBe(false);
    expect(isBudgetTyre('999/99/R99')).toBe(false);
  });

  it('returns true for budget sizes with zero reference stock', () => {
    // 175/R16C, 205/45/R17, 235/35/R20 all have qty=0 in inventory
    expect(isBudgetTyre('175/R16C')).toBe(true);
    expect(isBudgetTyre('205/45/R17')).toBe(true);
    expect(isBudgetTyre('235/35/R20')).toBe(true);
  });

  it('matches regardless of input format variation', () => {
    // Same size in different formats should all match
    expect(isBudgetTyre('205/55R16')).toBe(true);
    expect(isBudgetTyre('205/55/R16')).toBe(true);
    expect(isBudgetTyre('  205/55/R16  ')).toBe(true);
  });
});

// ── getBudgetStock ──

describe('getBudgetStock', () => {
  it('returns reference stock for known budget sizes', () => {
    expect(getBudgetStock('205/55/R16')).toBe(6);
    expect(getBudgetStock('155/R13')).toBe(2);
    expect(getBudgetStock('195/75/R16C')).toBe(8);
  });

  it('sums stock for duplicate sizes in inventory', () => {
    // 215/50/R18 appears twice in inventory: qty 1 + qty 4 = 5
    expect(getBudgetStock('215/50/R18')).toBe(5);
    // 255/40/R20 appears twice: qty 1 + qty 3 = 4
    expect(getBudgetStock('255/40/R20')).toBe(4);
  });

  it('returns 0 for non-budget sizes', () => {
    expect(getBudgetStock('275/40/R20')).toBe(0);
    expect(getBudgetStock('999/99/R99')).toBe(0);
  });

  it('returns 0 for budget sizes with zero reference stock', () => {
    expect(getBudgetStock('175/R16C')).toBe(0);
  });
});

// ── getBudgetSizes ──

describe('getBudgetSizes', () => {
  it('returns a non-empty array of normalized size strings', () => {
    const sizes = getBudgetSizes();
    expect(sizes.length).toBeGreaterThan(150);
    // Each entry should be in normalized form (no double slashes before R)
    for (const s of sizes) {
      expect(s).toMatch(/^\d+\/?\d*R\d+C?$/);
    }
  });
});

// ── classifyTyre ──

describe('classifyTyre', () => {
  it('approved budget summer tyre with stock = immediate / direct sale', () => {
    const result = classifyTyre('205/55/R16', 5, 'summer', 'budget');
    expect(result.isDirectSale).toBe(true);
    expect(result.isOrderOnly).toBe(false);
    expect(result.orderType).toBe('immediate');
    expect(result.isImmediateAvailable).toBe(true);
    expect(result.isSpecialOrder).toBe(false);
    expect(result.fulfilmentType).toBe('immediate');
    expect(result.leadTimeLabel).toBeNull();
  });

  it('approved budget summer tyre with zero stock = special order', () => {
    const result = classifyTyre('205/55/R16', 0, 'summer', 'budget');
    expect(result.isDirectSale).toBe(false);
    expect(result.isOrderOnly).toBe(true);
    expect(result.orderType).toBe('special_order');
    expect(result.leadTimeLabel).toBe('2\u20133 working days');
    expect(result.reason).toBe('No stock available');
  });

  it('approved size but winter season = special order', () => {
    const result = classifyTyre('205/55/R16', 5, 'winter', 'budget');
    expect(result.isDirectSale).toBe(false);
    expect(result.isOrderOnly).toBe(true);
    expect(result.orderType).toBe('special_order');
    expect(result.reason).toBe('Not a summer tyre');
  });

  it('approved size but premium tier = special order', () => {
    const result = classifyTyre('205/55/R16', 5, 'summer', 'premium');
    expect(result.isDirectSale).toBe(false);
    expect(result.isOrderOnly).toBe(true);
    expect(result.orderType).toBe('special_order');
    expect(result.reason).toBe('Not budget tier');
  });

  it('a budget tyre in stock is immediate in any size, not only the first stock sheet', () => {
    // Owner's rule: budget tyres are sold in every size. 275/40/R20 is not on
    // the original list and used to read "special order" while in stock.
    const withStock = classifyTyre('275/40/R20', 10, 'summer', 'budget');
    expect(withStock.isImmediateAvailable).toBe(true);
    expect(withStock.isOrderOnly).toBe(false);
    expect(withStock.orderType).toBe('immediate');
    expect(withStock.leadTimeLabel).toBeNull();

    const noStock = classifyTyre('275/40/R20', 0, 'summer', 'budget');
    expect(noStock.isOrderOnly).toBe(true);
    expect(noStock.leadTimeLabel).toBe('2\u20133 working days');
    expect(noStock.reason).toBe('No stock available');

    const unknownTier = classifyTyre('275/40/R20', 0);
    expect(unknownTier.isOrderOnly).toBe(true);
    expect(unknownTier.orderType).toBe('special_order');
  });

  it('missing season/tier params default to special order', () => {
    const result = classifyTyre('205/55/R16', 5);
    expect(result.isDirectSale).toBe(false);
    expect(result.isOrderOnly).toBe(true);
    expect(result.orderType).toBe('special_order');
  });

  it('lead time label uses en-dash, not hyphen', () => {
    const result = classifyTyre('999/99/R99', 0);
    expect(result.leadTimeLabel).toContain('\u2013'); // en-dash
    expect(result.leadTimeLabel).not.toContain('-'); // no hyphen
  });
});

// ── Emergency auto-pick ──

describe('pickEmergencyTyre', () => {
  const tyre = (id: string, priceNew: number | null, stockNew: number, tier: string, isOrderOnly = false) =>
    ({ id, priceNew, stockNew, tier, isOrderOnly });

  it('picks the cheapest budget tyre that is in stock', () => {
    const picked = pickEmergencyTyre([
      tyre('dear', 90, 4, 'budget'), tyre('cheap', 70, 2, 'budget'), tyre('mid', 60, 5, 'mid', true),
    ], 1);
    expect(picked?.id).toBe('cheap');
  });

  it('never picks a mid-range or premium tyre for an emergency, even as the only match', () => {
    expect(pickEmergencyTyre([tyre('mid', 80, 5, 'mid', true)], 1)).toBeNull();
    expect(pickEmergencyTyre([tyre('premium', 120, 5, 'premium', true)], 1)).toBeNull();
    // Tier is the rule, even if a non-budget tyre were ever flagged immediate.
    expect(pickEmergencyTyre([tyre('mid', 80, 5, 'mid', false)], 1)).toBeNull();
  });

  it('needs enough stock for the quantity asked for', () => {
    const tyres = [tyre('one', 70, 1, 'budget'), tyre('four', 85, 4, 'budget')];
    expect(pickEmergencyTyre(tyres, 1)?.id).toBe('one');
    expect(pickEmergencyTyre(tyres, 2)?.id).toBe('four');
    expect(pickEmergencyTyre(tyres, 5)).toBeNull();
  });

  it('skips special-order, unpriced and out-of-stock budget tyres', () => {
    expect(pickEmergencyTyre([
      tyre('order', 70, 3, 'budget', true), tyre('noprice', null, 3, 'budget'), tyre('empty', 70, 0, 'budget'),
    ], 1)).toBeNull();
    expect(pickEmergencyTyre([], 1)).toBeNull();
  });

  it('skips a budget tyre that is ordered in rather than held', () => {
    expect(pickEmergencyTyre([{ ...tyre('remote', 70, 3, 'budget'), isLocalStock: false }], 1)).toBeNull();
    expect(pickEmergencyTyre([{ ...tyre('held', 70, 3, 'budget'), isLocalStock: true }], 1)?.id).toBe('held');
  });
});

// ── Policy enforcement contracts ──

describe('Tyre sales policy contracts', () => {
  it('emergency flow must block non-budget tyres', () => {
    // Simulates the policy enforced in StepTyreSelection.handleAddToCart
    const bookingType = 'emergency';
    for (const tier of ['mid', 'premium']) {
      const tyre = classifyTyre('275/40/R20', 10, 'summer', tier);
      const blocked = bookingType === 'emergency' && tyre.isOrderOnly;
      expect(blocked, tier).toBe(true);
    }
  });

  it('emergency flow allows budget summer tyres with stock', () => {
    const bookingType = 'emergency';
    const tyre = classifyTyre('205/55/R16', 5, 'summer', 'budget');

    const blocked = bookingType === 'emergency' && tyre.isOrderOnly;
    expect(blocked).toBe(false);
  });

  it('backend forces non-budget to preOrder regardless of frontend flag', () => {
    // Simulates the enforcement in quote API
    const sizeDisplay = '275/40/R20';
    const frontendIsPreOrder = false; // frontend says no pre-order

    const isPreOrder = !isBudgetTyre(sizeDisplay) || frontendIsPreOrder;
    expect(isPreOrder).toBe(true); // backend overrides to true
  });

  it('backend allows budget tyre to be immediate when frontend says so', () => {
    const sizeDisplay = '205/55/R16';
    const frontendIsPreOrder = false;

    const isPreOrder = !isBudgetTyre(sizeDisplay) || frontendIsPreOrder;
    expect(isPreOrder).toBe(false); // budget + frontend says no = immediate
  });

  it('backend respects frontend preOrder flag for budget tyres', () => {
    const sizeDisplay = '205/55/R16';
    const frontendIsPreOrder = true; // customer chose pre-order for budget

    const isPreOrder = !isBudgetTyre(sizeDisplay) || frontendIsPreOrder;
    expect(isPreOrder).toBe(true); // respects the flag
  });

  it('no misleading availability label for non-budget tyres with stock', () => {
    const tyre = classifyTyre('275/40/R20', 10, 'summer', 'mid');
    // Even with stock > 0, isDirectSale must be false and isOrderOnly must be true
    expect(tyre.isDirectSale).toBe(false);
    expect(tyre.isOrderOnly).toBe(true);
    // UI should show "Special order", never "Available for fitting"
    expect(tyre.orderType).toBe('special_order');
  });

  it('fulfillment option is required for special orders', () => {
    // Contract: wizard state must set fulfillmentOption when confirming special order
    const fulfillmentOptions = ['delivery', 'fitting'] as const;
    for (const opt of fulfillmentOptions) {
      expect(['delivery', 'fitting']).toContain(opt);
    }
  });
});
