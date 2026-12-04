import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { jobRowLabel, summariseQuoteForCustomer } from '../quote-customer-summary';

const read = (p: string) => readFileSync(resolve(__dirname, '../../', p), 'utf8');

describe('first booking screen', () => {
  const first = read('components/booking/StepServiceType.tsx');

  it('says the price comes before details and payment', () => {
    expect(first).toContain('You see your total price before you enter your details or pay.');
    expect(first).not.toContain('driver-led');
  });

  it('does not claim a step count before the customer has chosen a flow', () => {
    // Emergency and repair bookings have seven steps, scheduled fitting eight.
    expect(first).not.toMatch(/Step 1 of \d/);
  });
});

describe('fitting place on the quote screen', () => {
  const pricing = read('components/booking/StepPricing.tsx');
  const types = read('components/booking/types.ts');

  it('offers the shop price to a scheduled customer quoted at their address, and the way back', () => {
    expect(pricing).toContain("state.bookingType === 'scheduled' && state.fittingLocation !== null");
    expect(pricing).toContain("handleChangeFittingLocation('shop')");
    expect(pricing).toContain("handleChangeFittingLocation('mobile')");
  });

  it('drops the old quote when the fitting place changes, so the price is fetched again', () => {
    const handler = pricing.slice(
      pricing.indexOf('const handleChangeFittingLocation'),
      pricing.indexOf('const breakdown = state.breakdown'),
    );
    expect(handler).toContain("lastFetchKeyRef.current = ''");
    expect(handler).toContain('recoveryCountRef.current = 0');
    expect(handler).toMatch(/fittingLocation: next,\s+quoteId: null,\s+breakdown: null,\s+quoteExpiresAt: null,/);
  });

  it('shows the shop, not the customer address, as the place of a shop fitting', () => {
    expect(pricing).toMatch(/state\.fittingLocation === 'shop' \? \(\s+<Text>Fitting at our shop: \{SHOP_ADDRESS_SHORT\}<\/Text>/);
  });

  it('uses the shop address printed on the home page', () => {
    const address = /SHOP_ADDRESS_SHORT = '([^']+)'/.exec(types)?.[1];
    expect(address).toBeTruthy();
    expect(read('components/duke/DukeHomePage.tsx')).toContain(address as string);
  });
});

describe('tyre price on the selection step', () => {
  const selection = read('components/booking/StepTyreSelection.tsx');

  it('prints the price of each tyre and says fitting comes in the quote', () => {
    expect(selection).toContain('{formatPrice(tyre.priceNew)}');
    expect(selection).toContain('Prices are per tyre. Fitting is added in your quote, before you pay.');
  });

  it('keeps a running tyre total in the phone bar and the desktop cart', () => {
    expect(selection).toContain('{formatPrice(cartTotal(cart))}');
    expect(read('components/booking/CartSummary.tsx')).toContain('{formatPrice(cartTotal(cart))}');
  });
});

describe('quote split shown to the customer', () => {
  const line = (
    type: 'tyre' | 'service' | 'callout' | 'surcharge' | 'discount',
    amount: number,
    extra: { quantity?: number; unitPrice?: number } = {},
  ) => ({ label: 'internal', type, amount, code: 'LINE_SUBTOTAL' as const, ...extra });

  // The quote priced on 4 Dec 2026 for one 225/40 R18 fitted a mile from the shop on a Sunday.
  const sundayMobile = {
    lineItems: [
      line('tyre', 90, { quantity: 1, unitPrice: 90 }),
      line('service', 18, { quantity: 1, unitPrice: 18 }),
      line('callout', 24),
      line('surcharge', 12),
      line('surcharge', 1.25),
    ],
    total: 145.25,
    vatAmount: 0,
  };
  const mobile = { bookingType: 'scheduled' as const, fittingLocation: 'mobile' as const };

  it('shows the tyre and one job row that add up to the total', () => {
    const summary = summariseQuoteForCustomer(sundayMobile, mobile);
    expect(summary).toEqual({
      rows: [
        { key: 'tyres', label: 'Tyre', detail: undefined, amount: 90 },
        { key: 'job', label: 'Fitting and travel to you', amount: 55.25 },
      ],
      total: 145.25,
    });
  });

  it('never names travel, weekend, weather, traffic or demand lines', () => {
    const summary = summariseQuoteForCustomer(sundayMobile, mobile);
    expect(summary?.rows.map((row) => row.key)).toEqual(['tyres', 'job']);
    expect(JSON.stringify(summary)).not.toContain('internal');
    const pricing = read('components/booking/StepPricing.tsx');
    expect(pricing).not.toContain('getDisplayBreakdown');
    expect(pricing).not.toMatch(/lineItems\.(map|filter)\(/);
  });

  it('gives the quantity and unit price for several tyres of one kind', () => {
    const summary = summariseQuoteForCustomer(
      { lineItems: [line('tyre', 199.98, { quantity: 2, unitPrice: 99.99 }), line('service', 36)], total: 235.98, vatAmount: 0 },
      mobile,
    );
    expect(summary?.rows[0]).toEqual({ key: 'tyres', label: 'Tyres (2)', detail: '2 x £99.99', amount: 199.98 });
    expect(summary?.rows[1].amount).toBe(36);
  });

  it('adds mixed tyres without a misleading unit price', () => {
    const summary = summariseQuoteForCustomer(
      {
        lineItems: [
          line('tyre', 66.66, { quantity: 2, unitPrice: 33.33 }),
          line('tyre', 80.1, { quantity: 1, unitPrice: 80.1 }),
          line('service', 54),
          line('discount', -5),
        ],
        total: 195.76,
        vatAmount: 0,
      },
      mobile,
    );
    expect(summary?.rows[0]).toEqual({ key: 'tyres', label: 'Tyres (3)', detail: undefined, amount: 146.76 });
    expect(summary?.rows[1].amount).toBe(49);
    expect(summary?.total).toBe(195.76);
  });

  it('names the job after where and how it is done', () => {
    expect(jobRowLabel({ bookingType: 'scheduled', fittingLocation: 'shop' })).toBe('Fitting at our shop');
    expect(jobRowLabel({ bookingType: 'scheduled', fittingLocation: 'mobile' })).toBe('Fitting and travel to you');
    expect(jobRowLabel({ bookingType: 'emergency', fittingLocation: null })).toBe('Emergency callout and fitting');
  });

  it('falls back to the total alone when a split would mislead', () => {
    // A repair has no tyre on the quote.
    expect(summariseQuoteForCustomer({ lineItems: [line('service', 45), line('callout', 24)], total: 69, vatAmount: 0 }, mobile)).toBeNull();
    // VAT added on top of the lines belongs to both rows.
    expect(summariseQuoteForCustomer({ ...sundayMobile, total: 174.3, vatAmount: 29.05 }, mobile)).toBeNull();
    // A discount larger than the job part.
    expect(summariseQuoteForCustomer({ lineItems: [line('tyre', 90, { quantity: 1, unitPrice: 90 }), line('discount', -10)], total: 80, vatAmount: 0 }, mobile)).toBeNull();
  });
});

describe('quote expiry', () => {
  it('clears the expired state when a renewed quote arrives', () => {
    const pricing = read('components/booking/StepPricing.tsx');
    const effect = pricing.slice(pricing.indexOf('// Calculate time remaining'), pricing.indexOf('// Format time as MM:SS'));
    expect(effect).toContain('setIsExpired(remaining === 0);');
    expect(effect).not.toContain('setIsExpired(true)');
    expect(effect).toContain('[state.quoteExpiresAt]');
  });
});
