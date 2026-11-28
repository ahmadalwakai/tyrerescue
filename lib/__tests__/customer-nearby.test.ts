import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { CUSTOMER_NEARBY_MAX_AGE_MS, customerNearbyEvidence } from '@/lib/notifications/customer-nearby-policy';

const mocks = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], filters: [] as unknown[], send: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { select: () => ({
  from() { return this; }, innerJoin() { return this; },
  where(filter: unknown) { mocks.filters.push(filter); return this; },
  orderBy() { return this; }, limit: async () => mocks.rows,
}) } }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerBookingStatus: mocks.send }));
import { notifyCustomerDriverNearby, sweepCustomerNearbyNotifications } from '@/lib/notifications/customer-nearby';

const NOW = Date.parse('2026-10-31T12:00:00Z');
const evidence = () => ({ status: 'en_route', driverId: 'driver-a', assignedDriverId: 'driver-a',
  driverLat: '55.8600', driverLng: '-4.2500', customerLat: '55.8610', customerLng: '-4.2510',
  driverLocationAt: new Date(NOW - 10_000),
});
const row = () => ({ bookingId: 'booking-a', ref: 'TR-EXAMPLE', ...evidence() });

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'true');
  mocks.rows = [row()]; mocks.filters = []; mocks.send.mockReset().mockResolvedValue(true);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('customer nearby GPS policy', () => {
  it('uses fresh physical proximity without inventing a route arrival time', () => {
    const result = customerNearbyEvidence(evidence(), NOW);
    expect(result?.distanceMiles).toBeGreaterThan(0);
    expect(result?.distanceMiles).toBeLessThan(0.35);
    expect(result?.driverLocationAt).toBe(new Date(NOW - 10_000).toISOString());
    expect(result).not.toHaveProperty('etaMinutes');
  });
  it.each(['paid', 'driver_assigned', 'arrived', 'in_progress', 'completed', 'cancelled'])('rejects status %s', (status) => {
    expect(customerNearbyEvidence({ ...evidence(), status }, NOW)).toBeNull();
  });
  it.each([null, 'different-driver'])('rejects a changed/unassigned driver: %s', (assignedDriverId) => {
    expect(customerNearbyEvidence({ ...evidence(), assignedDriverId }, NOW)).toBeNull();
  });
  it.each([null, 'invalid', new Date(NOW - CUSTOMER_NEARBY_MAX_AGE_MS - 1), new Date(NOW + 10_001)])('rejects stale/invalid/future GPS: %s', (driverLocationAt) => {
    expect(customerNearbyEvidence({ ...evidence(), driverLocationAt }, NOW)).toBeNull();
  });
  it.each([
    { driverLat: null }, { driverLng: '' }, { driverLat: Infinity }, { customerLat: NaN },
    { customerLng: -181 }, { driverLat: 91 }, { driverLat: 0, driverLng: 0 }, { customerLat: 0, customerLng: 0 },
  ])('rejects unusable coordinates %o', (invalid) => {
    expect(customerNearbyEvidence({ ...evidence(), ...invalid }, NOW)).toBeNull();
  });
  it('does not alert for a distant driver', () => {
    expect(customerNearbyEvidence({ ...evidence(), driverLat: 55.9 }, NOW)).toBeNull();
  });
});

describe('server customer nearby notification', () => {
  it('does not attempt direct delivery before the durable outbox is enabled', async () => {
    vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'false');
    expect(await notifyCustomerDriverNearby('driver-a', 'booking-a')).toBe(0);
    expect(mocks.filters).toHaveLength(0); expect(mocks.send).not.toHaveBeenCalled();
  });
  it('queues from current assigned GPS independently of a customer screen', async () => {
    expect(await notifyCustomerDriverNearby('driver-a', 'booking-a')).toBe(1);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({
      bookingId: 'booking-a', status: 'driver_nearby', eventKey: 'driver_nearby:booking-a:driver-a',
      data: expect.objectContaining({ ref: 'TR-EXAMPLE', driverId: 'driver-a', driverLocationAt: new Date(NOW - 10_000).toISOString() }),
    }));
    const query = new PgDialect().sqlToQuery(mocks.filters[0] as Parameters<PgDialect['sqlToQuery']>[0]);
    expect(query.params).toContain('driver-a'); expect(query.params).toContain('booking-a');
    expect(query.params).toContain('en_route');
    expect(query.sql).toContain('location_at');
  });
  it('repeated GPS fixes and the fallback sweep use the same durable event identity', async () => {
    await notifyCustomerDriverNearby('driver-a', 'booking-a');
    mocks.rows[0].driverLocationAt = new Date(NOW);
    await notifyCustomerDriverNearby('driver-a', 'booking-a');
    await sweepCustomerNearbyNotifications();
    expect(mocks.send.mock.calls.map(([input]) => input.eventKey)).toEqual(Array(3).fill('driver_nearby:booking-a:driver-a'));
  });
  it.each([
    { status: 'completed' }, { status: 'arrived' }, { driverId: 'driver-b' }, { assignedDriverId: 'driver-b' },
    { bookingId: 'booking-b' }, { driverLocationAt: new Date(NOW - 100_000) }, { driverLat: 55.9 },
  ])('rechecks filtered rows before enqueueing: %o', async (invalid) => {
    mocks.rows = [{ ...row(), ...invalid }];
    expect(await notifyCustomerDriverNearby('driver-a', 'booking-a')).toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it('does not count an unaccepted event as queued', async () => {
    mocks.send.mockResolvedValue(false);
    expect(await notifyCustomerDriverNearby('driver-a', 'booking-a')).toBe(0);
  });
});
