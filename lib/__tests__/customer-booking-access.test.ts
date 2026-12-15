import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { NextResponse } from 'next/server';

const state = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: string } } }));
vi.mock('@/lib/auth', () => ({ authMobile: async () => state.session }));

import { authorizeCustomerBooking, buildCustomerBookingTrackingUrl, getCustomerBookingAccessToken,
  setCustomerBookingAccessCookie, signCustomerBookingAccessToken, verifyCustomerBookingAccessToken } from '../customer-booking-access';

const booking = { id: '10000000-0000-4000-8000-000000000001', refNumber: 'TYR-ISOLATED-1', userId: 'owner' };
const secret = 'isolated-booking-capability-test-key-only';
const key = new TextEncoder().encode(secret);
beforeEach(() => { state.session = null; vi.stubEnv('CUSTOMER_BOOKING_ACCESS_SECRET', secret); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('customer booking capabilities', () => {
  it('permits the exact guest booking but rejects reference and id substitution', async () => {
    const token = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber });
    expect(await verifyCustomerBookingAccessToken(token, booking)).toBe(true);
    expect(await verifyCustomerBookingAccessToken(token, { ...booking, refNumber: 'TYR-ISOLATED-2' })).toBe(false);
    expect(await verifyCustomerBookingAccessToken(token, { ...booking, id: 'another-id' })).toBe(false);
    expect(await verifyCustomerBookingAccessToken(`${token.slice(0, -8)}tampered`, booking)).toBe(false);
  });

  it('accepts a location link\'s view-only token only where a route opts in', async () => {
    const link = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber, scope: 'link' });
    expect(await verifyCustomerBookingAccessToken(link, booking)).toBe(false);
    expect(await verifyCustomerBookingAccessToken(link, booking, { allowLinkScope: true })).toBe(true);
    const full = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber });
    expect(await verifyCustomerBookingAccessToken(full, booking)).toBe(true);
    expect(await verifyCustomerBookingAccessToken(full, booking, { allowLinkScope: true })).toBe(true);
    // An unknown scope is never accepted.
    const odd = await new SignJWT({ purpose: 'customer_booking_access', refNumber: booking.refNumber, scope: 'admin' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer('tyrerescue').setAudience('customer-booking')
      .setSubject(booking.id).setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(process.env.CUSTOMER_BOOKING_ACCESS_SECRET));
    expect(await verifyCustomerBookingAccessToken(odd, booking, { allowLinkScope: true })).toBe(false);
  });

  it('ends at a sooner time when asked, never in under a minute or past thirty days', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-22T12:00:00Z'));
    const short = await signCustomerBookingAccessToken({ ...{ bookingId: booking.id, refNumber: booking.refNumber }, expiresAt: new Date('2026-10-22T14:30:00Z') });
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(await verifyCustomerBookingAccessToken(short, booking)).toBe(true);
    vi.advanceTimersByTime(31 * 60 * 1000);
    expect(await verifyCustomerBookingAccessToken(short, booking)).toBe(false);
    vi.setSystemTime(new Date('2026-10-22T12:00:00Z'));
    const past = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber, expiresAt: new Date('2026-10-01T00:00:00Z') });
    expect(await verifyCustomerBookingAccessToken(past, booking)).toBe(true);
    vi.advanceTimersByTime(61 * 1000);
    expect(await verifyCustomerBookingAccessToken(past, booking)).toBe(false);
    vi.setSystemTime(new Date('2026-10-22T12:00:00Z'));
    const far = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber, expiresAt: new Date('2027-06-01T00:00:00Z') });
    expect(await verifyCustomerBookingAccessToken(far, booking)).toBe(true);
    vi.useRealTimers();
  });

  it('outlives a booking made 14 days ahead, expires after thirty days and rejects another purpose, audience, missing expiry and excessive lifetime', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-22T12:00:00Z'));
    const token = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber });
    // The latest bookable appointment is 14 days out; the emailed link must
    // still open on the day and the day after.
    vi.advanceTimersByTime(15 * 24 * 60 * 60 * 1000);
    expect(await verifyCustomerBookingAccessToken(token, booking)).toBe(true);
    vi.advanceTimersByTime(15 * 24 * 60 * 60 * 1000);
    expect(await verifyCustomerBookingAccessToken(token, booking)).toBe(false);
    for (const [purpose, audience, expiry] of [
      ['customer_invoice', 'customer-booking', '1h'],
      ['customer_booking_access', 'invoice', '1h'],
      ['customer_booking_access', 'customer-booking', null],
      ['customer_booking_access', 'customer-booking', '31d'],
    ] as const) {
      let jwt = new SignJWT({ purpose, refNumber: booking.refNumber }).setProtectedHeader({ alg: 'HS256' })
        .setIssuer('tyrerescue').setAudience(audience).setSubject(booking.id).setIssuedAt();
      if (expiry) jwt = jwt.setExpirationTime(expiry);
      expect(await verifyCustomerBookingAccessToken(await jwt.sign(key), booking)).toBe(false);
    }
  });

  it('requires exact customer ownership; other customers and staff do not gain access implicitly', async () => {
    const request = new Request('https://isolated.invalid/api/tracking/TYR-ISOLATED-1');
    for (const [id, role, allowed] of [['owner', 'customer', true], ['other', 'customer', false], ['owner', 'driver', false], ['owner', 'admin', false]] as const) {
      state.session = { user: { id, role } };
      expect(await authorizeCustomerBooking(request, booking)).toBe(allowed);
    }
    state.session = null;
    expect(await authorizeCustomerBooking(request, booking)).toBe(false);
  });

  it('uses scoped HttpOnly cookies and cannot borrow another booking cookie', async () => {
    const token = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber });
    const response = setCustomerBookingAccessCookie(NextResponse.json({ ok: true }), booking.refNumber, token);
    const cookie = response.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly'); expect(cookie).toContain('SameSite=lax'); expect(cookie).toContain('Max-Age=2592000');
    const request = new Request('https://isolated.invalid/api/tracking', { headers: { cookie: cookie.split(';')[0] } });
    expect(getCustomerBookingAccessToken(request)).toBeNull();
    expect(await authorizeCustomerBooking(request, booking)).toBe(true);
    expect(await authorizeCustomerBooking(request, { ...booking, refNumber: 'TYR-ISOLATED-2' })).toBe(false);
  });

  it('passes capabilities in headers or signed tracking links with exact booking binding', async () => {
    const url = await buildCustomerBookingTrackingUrl('https://isolated.invalid', booking);
    expect(new URL(url).pathname).toBe(`/tracking/${booking.refNumber}`);
    expect(await authorizeCustomerBooking(new Request(url), booking)).toBe(true);
    const token = getCustomerBookingAccessToken(new Request(url))!;
    expect(await authorizeCustomerBooking(new Request('https://isolated.invalid', { headers: { 'X-Booking-Access': token } }), booking)).toBe(true);
    expect(await authorizeCustomerBooking(new Request(url), { ...booking, id: 'another-id' })).toBe(false);
  });

  it('fails closed when no signing secret is configured', async () => {
    vi.stubEnv('CUSTOMER_BOOKING_ACCESS_SECRET', ''); vi.stubEnv('NEXTAUTH_SECRET', ''); vi.stubEnv('AUTH_SECRET', '');
    await expect(signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber })).rejects.toThrow('not configured');
    expect(await verifyCustomerBookingAccessToken('invalid', booking)).toBe(false);
  });
});
