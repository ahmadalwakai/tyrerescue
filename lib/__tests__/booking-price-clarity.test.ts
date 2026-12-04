import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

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
