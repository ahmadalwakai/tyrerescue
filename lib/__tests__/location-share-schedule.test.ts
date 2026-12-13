import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  booking: {} as Record<string, unknown>,
  patches: [] as Record<string, unknown>[],
  locks: [] as string[],
  available: true,
  pricing: vi.fn(),
  garageDistance: vi.fn(),
  driverDistance: vi.fn(),
  weather: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [state.booking] }) }) }),
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => { state.patches.push(patch); } }) }),
} }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({ withStripePaymentLock: async (key: string, work: () => Promise<unknown>) => { state.locks.push(key); return work(); } }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'test', logSecurityRejection: vi.fn(), RATE_LIMITS: { locationShare: {} }, rateLimitedResponse: vi.fn(),
}));
vi.mock('@/lib/availability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/availability')>();
  return { ...actual, validateScheduledSlotForBooking: async () => state.available
    ? { ok: true, slot: { id: 'slot-1', date: '2026-07-22', timeStart: '11:00' } }
    : { ok: false, code: 'SLOT_FULL', message: 'Selected scheduled time is fully booked.' } };
});
vi.mock('@/lib/quick-book-pricing', () => ({
  calculateQuickBookPricing: (...args: unknown[]) => state.pricing(...args), extractQuickBookTyreSnapshot: () => null,
  extractQuickBookTyreLineSelections: () => [], tyreLineInputsFromSelections: () => [],
}));
vi.mock('@/lib/quick-book-distance', () => ({
  resolveQuickBookDistance: (...args: unknown[]) => state.driverDistance(...args), distanceResultToKm: () => 8,
}));
vi.mock('@/lib/mapbox', () => ({ resolveDistance: (...args: unknown[]) => state.garageDistance(...args) }));
vi.mock('@/lib/weather', () => ({ getWeatherPricingContext: (...args: unknown[]) => state.weather(...args) }));

import { POST } from '@/app/api/location-share/[token]/route';
const token = 'x'.repeat(64);
const timing = { bookingType: 'scheduled', scheduledAt: '2026-07-22T10:00:00.000Z' };
const submit = () => POST(new Request('https://example.test/api/location-share/' + token, {
  method: 'POST', body: JSON.stringify({ lat: 55.86, lng: -4.25, address: '12 High Street' }),
}), { params: Promise.resolve({ token }) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-21T09:00:00Z'));
  state.booking = {
    id: 'quick-1', bookingId: null, status: 'pending_location', locationLinkToken: token, locationLinkUsed: false,
    locationLinkExpiry: new Date('2026-07-21T11:00:00Z'), priceBreakdown: { ...timing, pricingContext: 'scheduled_mobile_fitting', total: 100 },
    serviceType: 'fit', tyreSize: '205/55R16', tyreCount: 1, basePrice: '100', totalPrice: '120', adminAdjustmentAmount: '0',
  };
  state.available = true;
  state.patches = [];
  state.locks = [];
  state.pricing.mockReset().mockResolvedValue({ breakdown: { subtotal: 100, total: 120, distanceMiles: 5 }, tyreLineSelections: [] });
  const distance = { distanceMiles: 5, pricingDistanceMiles: 5, originLat: 55.8, originLng: -4.2, distanceSource: 'garage', selectedDriverId: null, durationMinutes: 20 };
  state.garageDistance.mockReset().mockResolvedValue(distance);
  state.driverDistance.mockReset().mockResolvedValue(distance);
  state.weather.mockReset().mockResolvedValue({ current: true });
});
afterEach(() => vi.useRealTimers());

it('shared location repricing preserves the appointment and uses garage distance without current weather', async () => {
  const response = await submit();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject(timing);
  expect(state.locks).toEqual(['quick-book:quick-1']);
  expect(state.garageDistance).toHaveBeenCalledWith({ lat: 55.86, lng: -4.25 }, []);
  expect(state.driverDistance).not.toHaveBeenCalled();
  expect(state.weather).not.toHaveBeenCalled();
  expect(state.pricing.mock.calls[0][0]).toMatchObject({ pricingContext: 'scheduled_mobile_fitting', bookingDate: new Date(timing.scheduledAt), weatherContext: null, durationMinutes: null });
  expect(state.patches[0].priceBreakdown).toMatchObject(timing);
});

it('customer location repricing preserves the admin-selected workspace rather than relabeling the booking', async () => {
  state.booking.priceBreakdown = { ...timing, workspaceSourceApp: 'duke_street_tyres', workspaceSourceLabel: 'Untrusted stale label' };
  expect((await submit()).status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ ...timing, workspaceSourceApp: 'duke_street_tyres', workspaceSourceLabel: 'Duke Street Tyres' });
});

it('unavailable scheduled slots prevent writes when the customer submits their location', async () => {
  state.available = false;
  expect((await submit()).status).toBe(409);
  expect(state.patches).toHaveLength(0);
  expect(state.pricing).not.toHaveBeenCalled();
});

it('location sharing cannot change an already-created booking', async () => {
  state.booking.bookingId = 'confirmed-booking';
  expect((await submit()).status).toBe(409);
  expect(state.patches).toHaveLength(0);
});

it('legacy emergency sharing retains its driver-distance and weather behavior', async () => {
  state.booking.priceBreakdown = { pricingContext: 'emergency_mobile_fitting', total: 100 };
  expect((await submit()).status).toBe(200);
  expect(state.driverDistance).toHaveBeenCalled();
  expect(state.weather).toHaveBeenCalled();
  expect(state.patches[0].priceBreakdown).toMatchObject({ bookingType: 'emergency', scheduledAt: null, pricingContext: 'emergency_mobile_fitting' });
});

it('keeps the vehicle saved on the quote', async () => {
  const vehicle = { registration: 'AB12CDE', make: 'Ford' };
  state.booking.priceBreakdown = { ...timing, vehicle };
  expect((await submit()).status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ vehicle });
});
