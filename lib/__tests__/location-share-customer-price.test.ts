import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ booking: null as Record<string, unknown> | null }));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.booking ? [state.booking] : []) }) }) }),
} }));

import {
  CUSTOMER_QUOTE_TTL_MS,
  customerNeedsPricePush,
  customerPayingPush,
  customerPaymentFailedPush,
  customerPriceStep,
  customerPriceSummary,
  liveCustomerQuote,
  readCustomerQuote,
  withCustomerQuote,
  type PriceStepBooking,
} from '@/lib/location-share/customer-price';
import { customerPricePageState } from '@/lib/location-share/customer-price-state';

const now = new Date('2026-12-14T16:00:00Z');
const line = (size: string, quantity = 1) => ({
  id: size, productId: 'p1', unitPrice: 60, brand: 'Budget', pattern: 'P', sizeDisplay: size,
  requestedSize: size, normalizedSize: size, quantity, service: 'fit',
});
const report = (answer: 'size' | 'confirm' | 'unknown', sizes: string[] = []) => ({ customerTyreReport: { answer, sizes, at: now.toISOString() } });

function quote(changes: Partial<PriceStepBooking> = {}): PriceStepBooking {
  return {
    bookingId: null, status: 'location_received', serviceType: 'fit', tyreSize: null, tyreCount: 1,
    locationLinkUsed: true, locationLat: '55.85', locationLng: '-4.20',
    locationLinkExpiry: new Date('2026-12-14T17:00:00Z'),
    priceBreakdown: report('size', ['205/55/R16']),
    ...changes,
  } as PriceStepBooking;
}

describe('customerPriceStep', () => {
  it('offers the single size the customer gave', () => {
    expect(customerPriceStep(quote(), now)).toEqual({ offer: true, size: '205/55/R16' });
  });

  it('prices the quote\'s own tyres, quantities and all, when the customer confirmed them', () => {
    const step = customerPriceStep(quote({
      tyreSize: '205/55R16',
      priceBreakdown: { tyreLines: [line('205/55/R16', 2)], ...report('confirm', ['205/55/R16']) },
    }), now);
    expect(step).toEqual({ offer: true, size: null });
  });

  it('prices a job without a tyre straight after the location, and a repair without its size', () => {
    expect(customerPriceStep(quote({ serviceType: 'assess', priceBreakdown: {} }), now)).toEqual({ offer: true, size: null });
    expect(customerPriceStep(quote({ serviceType: 'locking_nut', priceBreakdown: {} }), now)).toEqual({ offer: true, size: null });
    expect(customerPriceStep(quote({ serviceType: 'repair' }), now)).toEqual({ offer: true, size: null });
  });

  it.each([
    ['a booking already made', { bookingId: 'b1' }, 'finalized'],
    ['a dispatched job', { status: 'dispatched' }, 'closed'],
    ['a link past its grace period', { locationLinkExpiry: new Date('2026-12-14T15:00:00Z') }, 'closed'],
    ['no location yet', { locationLinkUsed: false }, 'location_first'],
    ['no tyre size yet', { priceBreakdown: {} }, 'size_first'],
    ['a repair with no size yet', { serviceType: 'repair', priceBreakdown: {} }, 'size_first'],
    ['"I can\'t find it"', { priceBreakdown: report('unknown') }, 'size_unknown'],
    ['several new sizes', { priceBreakdown: report('size', ['205/55/R16', '225/45/R17']) }, 'several_sizes'],
    // The admin priced R17 (say after a call); the customer's R16 must not undo it.
    ['a size that is not the tyres the admin priced', { tyreSize: '225/45R17', priceBreakdown: { tyreLines: [line('225/45/R17')], ...report('size', ['205/55/R16']) } }, 'size_differs'],
    // The page sends the centre of Glasgow with an address it could not find.
    ['an address the map could not find', { locationLat: '55.8642', locationLng: '-4.2518' }, 'rough_location'],
  ] as const)('does not offer a price for %s', (_label, changes, reason) => {
    expect(customerPriceStep(quote(changes as Partial<PriceStepBooking>), now)).toEqual({ offer: false, reason });
  });

  it('still offers within the 30 minutes after the link expired', () => {
    expect(customerPriceStep(quote({ locationLinkExpiry: new Date('2026-12-14T15:45:00Z') }), now).offer).toBe(true);
  });
});

describe('the stored customer quote', () => {
  const saved = { totalPence: 9480, quotedAt: now.toISOString(), expiresAt: new Date(now.getTime() + CUSTOMER_QUOTE_TTL_MS).toISOString(), etaMinutes: 19 };

  it('is kept beside the rest of the breakdown and can be paid for 15 minutes', () => {
    const breakdown = withCustomerQuote({ total: 94.8 }, saved);
    expect(breakdown).toEqual({ total: 94.8, customerQuote: saved });
    expect(liveCustomerQuote(breakdown, now)).toEqual(saved);
    expect(liveCustomerQuote(breakdown, new Date(now.getTime() + CUSTOMER_QUOTE_TTL_MS - 1))).toEqual(saved);
    expect(liveCustomerQuote(breakdown, new Date(now.getTime() + CUSTOMER_QUOTE_TTL_MS))).toBeNull();
  });

  it('ignores a damaged quote', () => {
    for (const bad of [{ ...saved, totalPence: 0 }, { ...saved, totalPence: 12.5 }, { ...saved, expiresAt: 5 }, 'x', null]) {
      expect(readCustomerQuote({ customerQuote: bad })).toBeNull();
    }
    expect(liveCustomerQuote({ customerQuote: { ...saved, expiresAt: 'not a date' } }, now)).toBeNull();
  });
});

describe('customerPriceSummary', () => {
  const breakdown = {
    subtotal: 79, vatAmount: 15.8, total: 94.8,
    bookingType: 'emergency', scheduledAt: null,
    lineItems: [
      { label: '205/55 R16 tyre x1', amount: 55, type: 'tyre' },
      { label: 'Call-out', amount: 24, type: 'callout' },
      { label: 'Discount', amount: 0, type: 'adjustment' },
      { label: 'Admin adjustment - regular, owes us for last time', amount: -5, type: 'discount', code: 'ADMIN_ADJUSTMENT' },
      { label: 'Subtotal', amount: 79, type: 'subtotal' },
      { label: 'VAT', amount: 15.8, type: 'vat' },
      { label: 'Total', amount: 94.8, type: 'total' },
    ],
    tyreLines: [line('205/55/R16')],
    // Internal: never on the customer's page.
    pricingDistanceMiles: 7.4, garageDistanceMiles: 11.8, serviceOrigin: { lat: 1, lng: 2 }, workspaceSourceApp: 'tyre_rescue',
  };

  it('shows the invoice lines, the tyre and the total, and nothing internal', () => {
    const summary = customerPriceSummary(breakdown, { totalPence: 9480, etaMinutes: 19, expiresAt: '2026-12-14T16:15:00.000Z' });
    expect(summary).toEqual({
      totalPence: 9480, total: 94.8, subtotal: 79, vatAmount: 15.8,
      // The admin's note stays with staff.
      lines: [{ label: '205/55 R16 tyre x1', amount: 55 }, { label: 'Call-out', amount: 24 }, { label: 'Price adjustment', amount: -5 }],
      tyres: [{ size: '205/55 R16', brand: 'Budget', quantity: 1 }],
      bookingType: 'emergency', scheduledAt: null, etaMinutes: 19, expiresAt: '2026-12-14T16:15:00.000Z',
    });
    expect(JSON.stringify(summary)).not.toMatch(/Distance|serviceOrigin|workspace|owes/);
  });

  it('shows nothing when the stored breakdown is not the quoted amount', () => {
    expect(customerPriceSummary(breakdown, { totalPence: 9481, etaMinutes: null, expiresAt: null })).toBeNull();
    expect(customerPriceSummary({ total: 'x' }, { totalPence: 9480, etaMinutes: null, expiresAt: null })).toBeNull();
  });
});

describe('staff alerts', () => {
  it('names the customer and the amount only', () => {
    expect(customerPayingPush('Sam', 9480)).toEqual({ title: 'Customer is paying online', body: 'Sam is paying £94.80 from the location link.' });
    expect(customerNeedsPricePush('  ')).toEqual({ title: 'Customer is waiting for a price', body: 'The customer asked for a price on the location link. Call them with it.' });
    expect(customerPaymentFailedPush('Sam')).toEqual({ title: 'Customer could not pay online', body: 'Sam tried to pay on the location link, but the booking could not be made. Call them.' });
  });
});

describe('customerPricePageState', () => {
  beforeEach(() => { state.booking = null; });

  it('offers "Get price", with a price still payable as shown', async () => {
    expect(await customerPricePageState(quote(), now)).toEqual({ state: 'offer', price: null });
    const priced = quote({ priceBreakdown: {
      ...report('size', ['205/55/R16']), subtotal: 79, vatAmount: 15.8, total: 94.8, lineItems: [],
      customerQuote: { totalPence: 9480, quotedAt: now.toISOString(), expiresAt: '2026-12-14T16:15:00.000Z', etaMinutes: null },
    } });
    expect(await customerPricePageState(priced, now)).toMatchObject({ state: 'offer', price: { totalPence: 9480 } });
  });

  it('tells the customer staff will call when the page cannot price it', async () => {
    expect(await customerPricePageState(quote({ priceBreakdown: report('unknown') }), now)).toEqual({ state: 'manual' });
    expect(await customerPricePageState(quote({ tyreSize: '225/45R17', priceBreakdown: { tyreLines: [line('225/45/R17')], ...report('size', ['205/55/R16']) } }), now)).toEqual({ state: 'manual' });
  });

  it('shows where a booking made from the quote stands', async () => {
    const made = quote({ bookingId: 'b1', priceBreakdown: { subtotal: 79, vatAmount: 15.8, total: 94.8, lineItems: [] } });
    const row = (changes: Record<string, unknown>) => ({ status: 'awaiting_payment', paymentType: 'full', totalAmount: '94.80', subtotal: '79.00', vatAmount: '15.80', ...changes });
    state.booking = row({});
    expect(await customerPricePageState(made, now)).toMatchObject({ state: 'awaiting_payment', price: { totalPence: 9480, expiresAt: null } });
    state.booking = row({ status: 'paid' });
    expect(await customerPricePageState(made, now)).toEqual({ state: 'paid' });
    // Dispatched before it was paid: not "payment received".
    state.booking = row({ status: 'driver_assigned' });
    expect(await customerPricePageState(made, now)).toEqual({ state: 'booked' });
    state.booking = row({ paymentType: 'cash' });
    expect(await customerPricePageState(made, now)).toEqual({ state: 'pay_on_site' });
    // A deposit link is the admin's to send, and a cancelled booking is not "confirmed".
    for (const changes of [{ paymentType: 'deposit' }, { status: 'cancelled' }]) {
      state.booking = row(changes);
      expect(await customerPricePageState(made, now)).toBeNull();
    }
  });

  it('shows the booking\'s own amount when the quote\'s lines are not its', async () => {
    state.booking = { status: 'awaiting_payment', paymentType: 'full', totalAmount: '99.60', subtotal: '83.00', vatAmount: '16.60' };
    const made = quote({ bookingId: 'b1', priceBreakdown: { subtotal: 79, vatAmount: 15.8, total: 94.8, lineItems: [] } });
    expect(await customerPricePageState(made, now)).toEqual({ state: 'awaiting_payment', price: {
      totalPence: 9960, total: 99.6, subtotal: 83, vatAmount: 16.6, lines: [], tyres: [],
      bookingType: 'emergency', scheduledAt: null, etaMinutes: null, expiresAt: null,
    } });
  });

  it('says nothing once the link and its grace period are over', async () => {
    state.booking = { status: 'paid', paymentType: 'full', totalAmount: '94.80' };
    const old = { locationLinkExpiry: new Date('2026-12-14T15:00:00Z') };
    expect(await customerPricePageState(quote(old), now)).toBeNull();
    expect(await customerPricePageState(quote({ ...old, bookingId: 'b1' }), now)).toBeNull();
  });
});
