import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ user: null as null | { id: string }, booking: null as null | { id: string; refNumber: string; userId: string | null },
  verify: vi.fn(), account: vi.fn(), bookingCount: vi.fn() }));
vi.mock('@/app/api/mobile/customer/_lib', () => ({ getCustomerMobileUser: async () => state.user }));
vi.mock('@/lib/customer-booking-access', () => ({ verifyCustomerBookingAccessToken: state.verify }));
vi.mock('@/lib/notifications/customer-notification-badge', () => ({ getCustomerAccountBadge: state.account, getCustomerBookingBadge: state.bookingCount }));
vi.mock('@/lib/db', () => ({ db: { select: () => ({ from() { return this; }, where() { return this; }, limit: async () => state.booking ? [state.booking] : [] }) } }));
import { GET } from '@/app/api/mobile/customer/notifications/unread/route';

const request = (query = '', headers: Record<string, string> = {}) => GET(new Request(`https://isolated.invalid/api/mobile/customer/notifications/unread${query}`, { headers }));
beforeEach(() => {
  state.user = null; state.booking = { id: 'booking-a', refNumber: 'TR-A', userId: 'owner-a' };
  state.verify.mockReset().mockResolvedValue(false);
  state.account.mockReset().mockResolvedValue(4); state.bookingCount.mockReset().mockResolvedValue(2);
});
describe('customer unread endpoint authorization', () => {
  it('requires a customer session for an account-wide count, ignoring arbitrary device tokens', async () => {
    expect((await request('?tokenId=some-other-device')).status).toBe(401);
    expect(state.account).not.toHaveBeenCalled(); expect(state.bookingCount).not.toHaveBeenCalled();
  });
  it('scopes signed-in totals to the current account even if unrelated guest evidence is supplied', async () => {
    state.user = { id: 'owner-a' };
    const response = await request('', { 'X-Booking-Access': 'unrelated-proof' });
    expect(await response.json()).toEqual({ unreadCount: 4, scope: 'account' });
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(state.account).toHaveBeenCalledExactlyOnceWith('owner-a');
    expect(state.verify).not.toHaveBeenCalled();
  });
  it('rejects guessed references and refuses credentials supplied only in a query string', async () => {
    state.verify.mockResolvedValue(true);
    expect((await request('?ref=TR-A')).status).toBe(403);
    expect((await request('?ref=TR-A&accessToken=proof')).status).toBe(403);
    expect(state.bookingCount).not.toHaveBeenCalled();
  });
  it('allows an exact guest proof with the guest marker, without adopting its booking owner account', async () => {
    state.verify.mockResolvedValue(true);
    const response = await request('?ref=tr-a', { 'X-Booking-Access': 'exact-proof' });
    expect(await response.json()).toEqual({ unreadCount: 2, scope: 'booking' });
    expect(state.verify).toHaveBeenCalledExactlyOnceWith('exact-proof', state.booking);
    expect(state.bookingCount).toHaveBeenCalledExactlyOnceWith('booking-a', null);
    expect(state.account).not.toHaveBeenCalled();
  });
  it('uses the account marker only when that customer owns the requested booking', async () => {
    state.user = { id: 'owner-a' };
    expect((await request('?ref=TR-A')).status).toBe(200);
    expect(state.bookingCount).toHaveBeenCalledExactlyOnceWith('booking-a', 'owner-a');
    state.user = { id: 'owner-b' };
    expect((await request('?ref=TR-A')).status).toBe(403);
  });
  it('does not turn backend failure into a false zero count', async () => {
    state.user = { id: 'owner-a' }; state.account.mockRejectedValue(new Error('unavailable'));
    const response = await request();
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty('unreadCount');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  });
});
