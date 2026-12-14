import { describe, expect, it } from 'vitest';
import {
  customerTyreSizePush,
  customerTyreStep,
  quoteTyreSizes,
  readCustomerTyreReport,
  recordCustomerTyreReport,
  TYRE_SIZE_GRACE_MS,
  withCustomerTyreReport,
  type CustomerTyreReport,
  type TyreStepBooking,
} from '@/lib/location-share/customer-tyre-size';

const now = new Date('2026-12-14T16:00:00Z');
const booking = (overrides: Partial<TyreStepBooking> = {}): TyreStepBooking => ({
  serviceType: 'fit',
  bookingId: null,
  status: 'location_received',
  tyreSize: null,
  priceBreakdown: { total: 120 },
  locationLinkExpiry: new Date('2026-12-14T17:00:00Z'),
  ...overrides,
});
const report = (overrides: Partial<CustomerTyreReport> = {}): CustomerTyreReport => ({
  answer: 'size', sizes: ['205/55/R16'], at: '2026-12-14T15:59:00.000Z', ...overrides,
});
const line = (size: string) => ({ id: 'tyre-1', productId: 'p1', unitPrice: 60, brand: 'B', pattern: 'P', sizeDisplay: size, requestedSize: size, normalizedSize: size, quantity: 1, service: 'fit' });

describe('when the customer is asked for their tyre size', () => {
  it('asks for a fitting or a repair', () => {
    expect(customerTyreStep(booking(), now)).toEqual({ ask: true, quoteSizes: [] });
    expect(customerTyreStep(booking({ serviceType: 'repair' }), now).ask).toBe(true);
    expect(customerTyreStep(booking({ serviceType: null }), now).ask).toBe(true);
  });

  it('does not ask for a job that needs no tyre size', () => {
    expect(customerTyreStep(booking({ serviceType: 'assess' }), now).ask).toBe(false);
    expect(customerTyreStep(booking({ serviceType: 'locking_nut' }), now).ask).toBe(false);
  });

  it('does not ask once the booking has been made', () => {
    expect(customerTyreStep(booking({ bookingId: 'b1' }), now).ask).toBe(false);
    expect(customerTyreStep(booking({ status: 'dispatched' }), now).ask).toBe(false);
  });

  it('keeps asking a short while after the link expires, then stops', () => {
    const expiry = new Date(now.getTime() - TYRE_SIZE_GRACE_MS);
    expect(customerTyreStep(booking({ locationLinkExpiry: expiry }), now).ask).toBe(true);
    expect(customerTyreStep(booking({ locationLinkExpiry: expiry.toISOString() }), new Date(now.getTime() + 1)).ask).toBe(false);
    expect(customerTyreStep(booking({ locationLinkExpiry: null }), now).ask).toBe(true);
  });

  it('stops after an answer, except "I can\'t find it", which leaves room to send it later', () => {
    expect(customerTyreStep(booking({ priceBreakdown: { customerTyreReport: report() } }), now).ask).toBe(false);
    expect(customerTyreStep(booking({ priceBreakdown: { customerTyreReport: report({ answer: 'confirm' }) } }), now).ask).toBe(false);
    expect(customerTyreStep(booking({ priceBreakdown: { customerTyreReport: report({ answer: 'unknown', sizes: [] }) } }), now).ask).toBe(true);
  });

  it('offers the quote\'s sizes to confirm, as printed on a tyre', () => {
    expect(customerTyreStep(booking({ tyreSize: '205/55R16' }), now).quoteSizes).toEqual(['205/55 R16']);
    const lines = { tyreLines: [line('205/55/R16'), line('225/45/R17'), line('205/55/R16')] };
    expect(customerTyreStep(booking({ tyreSize: '205/55/R16', priceBreakdown: lines }), now).quoteSizes)
      .toEqual(['205/55 R16', '225/45 R17']);
  });
});

describe('the sizes on a quote', () => {
  it('come from its tyre lines first, then its size field, and leave out what is not a size', () => {
    expect(quoteTyreSizes({ tyreSize: '195/65R15', priceBreakdown: { tyreLines: [line('205/55/R16')] } })).toEqual(['205/55/R16']);
    expect(quoteTyreSizes({ tyreSize: '195/65R15', priceBreakdown: null })).toEqual(['195/65/R15']);
    expect(quoteTyreSizes({ tyreSize: 'unknown', priceBreakdown: {} })).toEqual([]);
    expect(quoteTyreSizes({ tyreSize: null, priceBreakdown: {} })).toEqual([]);
  });
});

describe('the customer\'s answer on the quote', () => {
  it('is read back only when it is well formed', () => {
    expect(readCustomerTyreReport({ customerTyreReport: report() })).toEqual(report());
    expect(readCustomerTyreReport(null)).toBeNull();
    expect(readCustomerTyreReport({ customerTyreReport: { answer: 'maybe', sizes: [], at: 'x' } })).toBeNull();
    expect(readCustomerTyreReport({ customerTyreReport: { answer: 'size', sizes: [3], at: 'x' } })).toBeNull();
    expect(readCustomerTyreReport({ customerTyreReport: { answer: 'size', sizes: [] } })).toBeNull();
  });

  it('is added without dropping the rest of the breakdown', () => {
    expect(recordCustomerTyreReport({ total: 120, pricingContext: 'assisted_chat' }, report()))
      .toEqual({ total: 120, pricingContext: 'assisted_chat', customerTyreReport: report() });
    expect(recordCustomerTyreReport(null, report())).toEqual({ customerTyreReport: report() });
  });

  it('survives a rebuilt breakdown', () => {
    expect(withCustomerTyreReport({ total: 99 }, { total: 120, customerTyreReport: report() }))
      .toEqual({ total: 99, customerTyreReport: report() });
    expect(withCustomerTyreReport({ total: 99 }, { total: 120 })).toEqual({ total: 99 });
    expect(withCustomerTyreReport({ total: 99 }, null)).toEqual({ total: 99 });
  });
});

describe('the staff alert for the answer', () => {
  const push = (r: CustomerTyreReport, quoteSizes: string[] = [], customerName: string | null = 'Sam') =>
    customerTyreSizePush({ customerName, report: r, quoteSizes });

  it('gives a new size and says where it goes', () => {
    expect(push(report())).toEqual({
      title: 'Customer tyre size received',
      body: 'Sam: 205/55 R16. Add it to the quote in Assisted Chat.',
    });
  });

  it('says the size was confirmed, typed or tapped', () => {
    const confirmed = { title: 'Customer confirmed tyre size', body: 'Sam confirmed 205/55 R16.' };
    expect(push(report({ answer: 'confirm' }), ['205/55/R16'])).toEqual(confirmed);
    expect(push(report(), ['205/55/R16'])).toEqual(confirmed);
  });

  it('warns when only some of the quote\'s sizes were given', () => {
    expect(push(report(), ['205/55/R16', '225/45/R17'])).toEqual({
      title: 'Customer tyre size differs',
      body: 'Sam says 205/55 R16, but the quote has 205/55 R16 and 225/45 R17. Check it before sending the price.',
    });
  });

  it('warns when the customer\'s size is not the one on the quote', () => {
    expect(push(report({ sizes: ['225/45/R17'] }), ['205/55/R16', '195/65/R15'])).toEqual({
      title: 'Customer tyre size differs',
      body: 'Sam says 225/45 R17, but the quote has 205/55 R16 and 195/65 R15. Check it before sending the price.',
    });
  });

  it('asks staff to call when the customer could not find it', () => {
    expect(push(report({ answer: 'unknown', sizes: [] }), [], '  ')).toEqual({
      title: 'Customer could not find tyre size',
      body: 'The customer could not find their tyre size. Call them to check.',
    });
  });
});
