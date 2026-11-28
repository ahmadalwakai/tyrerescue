export interface CustomerLiveActivityState {
  status: string;
  driverName: string;
  estimatedArrivalAt: number | null;
  updatedAt: number;
  staleAt: number;
}

export const LIVE_ACTIVITY_TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial']);

export function buildCustomerLiveActivityState(input: {
  status: string; driverName?: string | null; estimatedArrivalAt?: string | null; driverLocationAt?: string | null;
}, now = Date.now()): CustomerLiveActivityState {
  const locationAt = Date.parse(input.driverLocationAt ?? '');
  const arrivalAt = Date.parse(input.estimatedArrivalAt ?? '');
  const fresh = Number.isFinite(locationAt) && locationAt <= now + 30_000 && locationAt >= now - 180_000;
  const validEta = input.status === 'en_route' && fresh && Number.isFinite(arrivalAt) && arrivalAt > now && arrivalAt <= now + 86_400_000;
  return {
    status: input.status,
    driverName: (input.driverName ?? '').trim().split(/\s+/)[0].slice(0, 40),
    estimatedArrivalAt: validEta ? Math.floor(arrivalAt / 1000) : null,
    updatedAt: Math.floor(now / 1000),
    staleAt: Math.floor((input.status === 'en_route' && fresh ? Math.min(now + 90_000, locationAt + 180_000) : now + 90_000) / 1000),
  };
}

export function customerLiveActivityPayload(state: CustomerLiveActivityState, end = LIVE_ACTIVITY_TERMINAL_STATUSES.has(state.status)) {
  return { aps: {
    timestamp: state.updatedAt,
    event: end ? 'end' : 'update',
    'content-state': state,
    ...(end ? { 'dismissal-date': state.updatedAt + 60 } : { 'stale-date': state.staleAt }),
  } };
}
