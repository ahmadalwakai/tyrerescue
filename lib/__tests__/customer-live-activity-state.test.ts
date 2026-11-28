import { describe, expect, it } from 'vitest';
import { buildCustomerLiveActivityState, customerLiveActivityPayload } from '@/lib/live-activities/state';

const now = Date.parse('2026-10-31T12:00:00Z');
const valid = { status: 'en_route', driverName: ' Alice Driver ', driverLocationAt: new Date(now - 5000).toISOString(), estimatedArrivalAt: new Date(now + 120_000).toISOString() };

describe('private, fresh Live Activity content', () => {
  it('uses seconds, first name and no address or account credentials', () => {
    const state = buildCustomerLiveActivityState(valid, now);
    expect(state).toEqual({ status: 'en_route', driverName: 'Alice', estimatedArrivalAt: now / 1000 + 120, updatedAt: now / 1000, staleAt: now / 1000 + 90 });
    expect(Object.keys(state)).toHaveLength(5);
  });
  it.each(['paid', 'driver_assigned', 'arrived', 'in_progress', 'completed'])('does not display a driving ETA while %s', status => {
    expect(buildCustomerLiveActivityState({ ...valid, status }, now).estimatedArrivalAt).toBeNull();
  });
  it.each([null, 'invalid', new Date(now - 180_001).toISOString(), new Date(now + 30_001).toISOString()])('hides the estimate for stale/invalid driver location %s', driverLocationAt => {
    expect(buildCustomerLiveActivityState({ ...valid, driverLocationAt }, now).estimatedArrivalAt).toBeNull();
  });
  it.each([null, 'invalid', new Date(now - 1).toISOString(), new Date(now + 86_400_001).toISOString()])('hides invalid arrival %s', estimatedArrivalAt => {
    expect(buildCustomerLiveActivityState({ ...valid, estimatedArrivalAt }, now).estimatedArrivalAt).toBeNull();
  });
  it('marks the widget stale no later than the driver location expires', () => {
    expect(buildCustomerLiveActivityState({ ...valid, driverLocationAt: new Date(now - 175_000).toISOString() }, now).staleAt).toBe(now / 1000 + 5);
  });
  it('keeps the source timestamp so a slow dispatch cannot supersede a newer snapshot', () => {
    const old = customerLiveActivityPayload(buildCustomerLiveActivityState(valid, now));
    const next = customerLiveActivityPayload(buildCustomerLiveActivityState(valid, now + 50_000));
    expect(old.aps.timestamp).toBeLessThan(next.aps.timestamp);
  });
  it.each(['completed', 'cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial'])('ends %s activities with a short dismissal window', status => {
    const payload = customerLiveActivityPayload(buildCustomerLiveActivityState({ ...valid, status }, now));
    expect(payload.aps.event).toBe('end');
    expect('dismissal-date' in payload.aps ? payload.aps['dismissal-date'] : null).toBe(now / 1000 + 60);
    expect(payload.aps['content-state'].estimatedArrivalAt).toBeNull();
  });
});
