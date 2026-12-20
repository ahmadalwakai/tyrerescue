import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import type { AdminQuoteDraft, QuickBooking } from '@/lib/db/schema';

const state = vi.hoisted(() => ({
  quick: null as unknown,
  quote: null as unknown,
  updates: [] as unknown[],
  selectCount: 0,
  available: true,
  locks: [] as string[],
  pricing: vi.fn(),
  emergencyDistance: vi.fn(),
  garageDistance: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ authMobile: async () => ({ user: { id: 'admin-1', email: 'admin@example.test', name: 'Admin', role: 'admin' } }) }));
vi.mock('@/lib/db', () => ({ db: {
  select: () => {
    state.selectCount += 1;
    let table: string;
    const rows = () => table === 'quick_bookings' ? (state.quick ? [state.quick] : []) : (state.quote ? [state.quote] : []);
    const chain = {
      from(value: Parameters<typeof getTableName>[0]) { table = getTableName(value); return chain; },
      where() { return chain; },
      orderBy() { return chain; },
      limit(count: number) { return Promise.resolve(rows().slice(0, count)); },
      then(resolve: (value: unknown[]) => unknown, reject?: (error: unknown) => unknown) { return Promise.resolve(rows()).then(resolve, reject); },
    };
    return chain;
  },
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: () => {
    state.updates.push(patch);
    state.quote = { ...(state.quote as object), ...patch };
    return { returning: async () => [state.quote] };
  } }) }),
} }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({
  withStripePaymentLock: async (key: string, work: () => Promise<unknown>) => { state.locks.push(key); return work(); },
}));
vi.mock('@/lib/availability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/availability')>();
  return { ...actual, validateScheduledSlotForBooking: async () => state.available
    ? { ok: true, slot: { id: 'slot-1', date: '2026-07-22', timeStart: '11:00' } }
    : { ok: false, code: 'SLOT_FULL', message: 'Selected scheduled time is fully booked.' } };
});
vi.mock('@/lib/voodoo-sms', () => ({ normalizeUkPhoneNumber: (value: string) => value }));
vi.mock('@/lib/quick-book-pricing', () => ({
  calculateQuickBookPricing: (...args: unknown[]) => state.pricing(...args),
  extractQuickBookTyreLineSelections: () => [],
  extractQuickBookTyreSnapshot: () => null,
  QuickBookPricingError: class extends Error {},
}));
vi.mock('@/lib/quick-book-distance', () => ({
  resolveQuickBookDistance: (...args: unknown[]) => state.emergencyDistance(...args),
  distanceResultToKm: () => 8,
}));
vi.mock('@/lib/mapbox', () => ({ resolveDistance: (...args: unknown[]) => state.garageDistance(...args) }));

import {
  buildAdminQuoteInsert,
  buildAdminQuoteUpdate,
  buildAdminQuoteWhatsAppMessage,
  buildAdminQuoteConfirmationWhatsAppMessages,
  createAdminQuoteSchema,
  serializeAdminQuotes,
  validateAdminQuoteScheduleForConfirmation,
} from '@/lib/admin-quotes';
import { POST as confirmQuote } from '@/app/api/admin/quotes/[id]/confirm/route';

const quickId = '11111111-1111-4111-8111-111111111111';
const quoteId = '22222222-2222-4222-8222-222222222222';
const appointment = '2026-07-22T10:00:00.000Z';
const timing = { bookingType: 'scheduled' as const, scheduledAt: appointment };
const input = { quickBookingId: quickId, ...timing, priceAmount: 12000, tyreSize: '205/55R16', quantity: 1 };
const quote = () => state.quote as AdminQuoteDraft;
const quick = () => state.quick as QuickBooking;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-21T09:00:00Z'));
  state.available = true;
  state.updates = [];
  state.locks = [];
  state.selectCount = 0;
  state.pricing.mockReset().mockResolvedValue({ breakdown: { total: 125 }, normalizedTyreSize: '205/55R16' });
  state.emergencyDistance.mockReset().mockResolvedValue({ pricingDistanceMiles: 5 });
  state.garageDistance.mockReset().mockResolvedValue({ pricingDistanceMiles: 5 });
  state.quick = {
    id: quickId, bookingId: null, customerName: 'Caller', customerPhone: '07700900123',
    priceBreakdown: { ...timing, pricingContext: 'scheduled_mobile_fitting' },
    serviceType: 'fit', tyreSize: '205/55R16', tyreCount: 1, locationLat: '55.86', locationLng: '-4.25',
    locationAddress: '12 High Street', locationPostcode: 'G1 1AA', distanceKm: '8', updatedAt: new Date('2026-07-21T08:58:00Z'),
  };
  state.quote = {
    id: quoteId, quoteRef: 'TRQ-1001', quickBookingId: quickId, customerName: 'Caller', customerPhone: '07700900123',
    address: '12 High Street', postcode: 'G1 1AA', latitude: '55.86', longitude: '-4.25', tyreSize: '205/55R16', quantity: 1,
    lockingWheelNutStatus: null, lockingWheelNutChargePence: 0, priceAmount: 12000, currency: 'GBP', quoteStatus: 'QUOTED',
    expiresAt: new Date('2026-07-21T11:00:00Z'), confirmedAt: null, confirmationMethod: null, selectedPaymentOption: null,
    createdByAdminId: 'admin-1', internalNotes: null, createdAt: new Date('2026-07-21T08:59:00Z'), updatedAt: new Date('2026-07-21T08:59:00Z'),
  };
});
afterEach(() => vi.useRealTimers());

describe('scheduled admin quotes', () => {
  it('accepts timing schema and retains the linked scheduled quote without changing the appointment', async () => {
    expect(createAdminQuoteSchema.parse(input)).toMatchObject(timing);
    const saved = await buildAdminQuoteInsert(input, 'admin-1');
    expect(saved).toMatchObject({ quickBookingId: quickId, priceAmount: 12000 });
    expect(quick().priceBreakdown).toMatchObject(timing);
    expect(state.updates).toHaveLength(0);
  });

  it('rejects unlinked, mismatched and omitted scheduled context instead of silently falling back to emergency', async () => {
    await expect(buildAdminQuoteInsert({ ...input, quickBookingId: null }, 'admin-1')).rejects.toThrow('Price the scheduled booking');
    await expect(buildAdminQuoteInsert({ ...input, scheduledAt: '2026-07-22T11:00:00Z' }, 'admin-1')).rejects.toThrow('appointment changed');
    await expect(buildAdminQuoteInsert({ quickBookingId: quickId, priceAmount: 12000 }, 'admin-1')).rejects.toThrow('Reload and review');
    await expect(buildAdminQuoteInsert({ ...input, bookingType: 'emergency', scheduledAt: null }, 'admin-1')).rejects.toThrow('Reload and review');
  });

  it('scheduled create and update reject a full slot without changing saved quotes', async () => {
    state.available = false;
    await expect(buildAdminQuoteInsert(input, 'admin-1')).rejects.toThrow('fully booked');
    await expect(buildAdminQuoteUpdate(input, quote())).rejects.toThrow('fully booked');
    expect(state.updates).toHaveLength(0);
  });

  it('repricing uses appointment date, scheduled pricing and garage origin when no distance is stored', async () => {
    state.quick = { ...quick(), distanceKm: null };
    const update = await buildAdminQuoteUpdate({ ...input, refreshPrice: true }, quote());
    expect(update.priceAmount).toBe(12500);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ pricingContext: 'scheduled_mobile_fitting', bookingDate: new Date(appointment) });
    expect(state.garageDistance).toHaveBeenCalledWith({ lat: 55.86, lng: -4.25 }, []);
    expect(state.emergencyDistance).not.toHaveBeenCalled();
  });

  it('list serialization batches linked timing and includes the London appointment in every message', async () => {
    const values = await serializeAdminQuotes([quote(), { ...quote(), id: 'other' }]);
    expect(state.selectCount).toBe(1);
    for (const value of values) {
      expect(value).toMatchObject({ ...timing, isExpired: false });
      expect(value.whatsappMessage).toContain('22 Jul 2026, 11:00 (UK time)');
      for (const message of Object.values(value.confirmationWhatsAppMessages)) expect(message).toContain('22 Jul 2026, 11:00 (UK time)');
    }
  });

  it('a changed linked draft is displayed as expired and cannot be phone-confirmed', async () => {
    state.quick = { ...quick(), updatedAt: new Date('2026-07-21T09:01:00Z') };
    const expired = (await serializeAdminQuotes([quote()]))[0];
    expect(expired).toMatchObject({ isExpired: true, scheduleNeedsReview: true, quoteStatus: 'EXPIRED' });
    expect(expired.whatsappMessage).toContain('has expired');
    for (const message of Object.values(expired.confirmationWhatsAppMessages)) {
      expect(message).toContain('has expired');
      expect(message).not.toContain('is confirmed');
      expect(message).not.toContain('11:00');
    }
    await expect(validateAdminQuoteScheduleForConfirmation(quote())).rejects.toThrow('changed after this quote');
  });

  it('notes cannot clear stale timing and an expired linked quote cannot be reactivated without repricing', async () => {
    state.quick = { ...quick(), updatedAt: new Date('2026-07-21T09:01:00Z') };
    vi.setSystemTime(new Date('2026-07-21T09:02:00Z'));
    const notes = await buildAdminQuoteUpdate({ ...timing, internalNotes: 'Customer will call back' }, quote());
    state.quote = { ...quote(), ...notes };
    expect(quote().quoteStatus).toBe('EXPIRED');
    for (const patch of [{ quoteStatus: 'QUOTED' as const }, { expiresAt: '2026-07-21T12:00:00Z' }, { quoteStatus: 'DRAFT' as const, priceAmount: 12000 }]) {
      await expect(buildAdminQuoteUpdate({ ...timing, ...patch }, quote())).rejects.toThrow('Recalculate this expired quote');
    }
  });

  it('reactivation after switching to emergency uses the current draft pricing and preserves its operator adjustment', async () => {
    state.quick = { ...quick(), priceBreakdown: { bookingType: 'emergency', scheduledAt: null, pricingContext: 'assisted_chat' }, adminAdjustmentAmount: '-25', adminAdjustmentReason: 'Agreed final price', locationAddress: 'New address', tyreSize: '225/45R17' };
    state.quote = { ...quote(), quoteStatus: 'EXPIRED', selectedPaymentOption: 'CASH_ON_ARRIVAL', confirmedAt: new Date() };
    state.pricing.mockImplementation(async (pricing: { adminAdjustmentAmount: number }) => ({ breakdown: { total: 120 + pricing.adminAdjustmentAmount }, normalizedTyreSize: '225/45R17' }));
    const emergency = { bookingType: 'emergency' as const, scheduledAt: null };
    await expect(buildAdminQuoteUpdate({ ...emergency, quoteStatus: 'QUOTED', priceAmount: 12000 }, quote())).rejects.toThrow('Recalculate this expired quote');
    const update = await buildAdminQuoteUpdate({ ...emergency, refreshPrice: true, priceAmount: 12000, lockingWheelNutChargePence: 0 }, quote());
    expect(update).toMatchObject({ priceAmount: 9500, address: 'New address', quoteStatus: 'QUOTED', confirmedAt: null, selectedPaymentOption: null });
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ pricingContext: 'assisted_chat', tyreSize: '225/45R17', adminAdjustmentAmount: -25, adminAdjustmentReason: 'Agreed final price' });
    const refreshed = (await serializeAdminQuotes([{ ...quote(), ...update }]))[0];
    expect(refreshed.whatsappMessage).toContain('£95.00');
    expect(refreshed.confirmationWhatsAppMessages.FULL_PAYMENT).toContain('£95.00');
  });

  it('confirmation refuses a quote expired before its time, as when the customer changed the job, and changes nothing', async () => {
    // As lib/location-share/expire-saved-quotes.ts leaves it.
    state.quote = { ...quote(), quoteStatus: 'EXPIRED' };
    const response = await confirmQuote(new Request('https://example.test/confirm', {
      method: 'POST', body: JSON.stringify({ selectedPaymentOption: 'CASH_ON_ARRIVAL', ...timing }),
    }), { params: Promise.resolve({ id: quoteId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ nextAction: 'RECALCULATE_REQUIRED' });
    expect(state.updates).toHaveLength(0);
  });

  it('confirmation returns scheduled timing and uses the same quick-book lock as date edits', async () => {
    const response = await confirmQuote(new Request('https://example.test/api/admin/quotes/' + quoteId + '/confirm', {
      method: 'POST', body: JSON.stringify({ selectedPaymentOption: 'CASH_ON_ARRIVAL', ...timing }),
    }), { params: Promise.resolve({ id: quoteId }) });
    expect(response.status).toBe(200);
    expect(state.locks).toEqual([`quick-book:${quickId}`]);
    const body = await response.json();
    expect(body.quote).toMatchObject(timing);
    expect(body.whatsappMessage).toContain('11:00 (UK time)');
    expect(state.updates).toHaveLength(1);
  });

  it('confirmation requires the reviewed scheduled appointment and rejects a stale client even at the same total', async () => {
    for (const reviewed of [{}, { ...timing, scheduledAt: '2026-07-22T11:00:00Z' }, { bookingType: 'emergency', scheduledAt: null }]) {
      const response = await confirmQuote(new Request('https://example.test/confirm', {
        method: 'POST', body: JSON.stringify({ selectedPaymentOption: 'CASH_ON_ARRIVAL', ...reviewed }),
      }), { params: Promise.resolve({ id: quoteId }) });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ nextAction: 'RECALCULATE_REQUIRED' });
    }
    expect(state.updates).toHaveLength(0);
  });

  it('confirmation fails with a review response if capacity disappeared, without storing phone confirmation', async () => {
    state.available = false;
    const response = await confirmQuote(new Request('https://example.test/confirm', {
      method: 'POST', body: JSON.stringify({ selectedPaymentOption: 'CASH_ON_ARRIVAL', ...timing }),
    }), { params: Promise.resolve({ id: quoteId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ nextAction: 'RECALCULATE_REQUIRED' });
    expect(state.updates).toHaveLength(0);
  });

  it('historical finalized scheduled bookings remain readable without treating their occupied slot as a new reservation', async () => {
    state.quick = { ...quick(), bookingId: 'created-booking', updatedAt: new Date('2026-07-21T09:01:00Z') };
    state.available = false;
    expect((await serializeAdminQuotes([quote()]))[0]).toMatchObject({ ...timing, scheduleNeedsReview: false });
    await expect(validateAdminQuoteScheduleForConfirmation(quote())).resolves.toBeUndefined();
    await expect(buildAdminQuoteInsert(input, 'admin-1')).rejects.toThrow('already created');
  });

  it('legacy emergency quotes remain compatible and customer messages do not invent an appointment', async () => {
    state.quick = { ...quick(), priceBreakdown: {}, bookingId: null };
    await expect(buildAdminQuoteInsert({ quickBookingId: quickId, priceAmount: 12000 }, 'admin-1')).resolves.toMatchObject({ priceAmount: 12000 });
    const value = (await serializeAdminQuotes([quote()]))[0];
    expect(value).toMatchObject({ bookingType: 'emergency', scheduledAt: null });
    expect(value.whatsappMessage).not.toContain('Scheduled service');
    expect(buildAdminQuoteWhatsAppMessage({ quoteRef: 'TRQ-1', quantity: 1, tyreSize: null, priceAmount: 12000, expiresAt: new Date(), ...timing })).toContain('11:00 (UK time)');
    expect(buildAdminQuoteConfirmationWhatsAppMessages({ quoteRef: 'TRQ-1', priceAmount: 12000, ...timing }).FULL_PAYMENT).toContain('11:00 (UK time)');
  });
});
