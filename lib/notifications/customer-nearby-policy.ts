/** No network requests or client-side timers are needed to evaluate proximity. */
export const CUSTOMER_NEARBY_MAX_AGE_MS = 90_000;
export const CUSTOMER_NEARBY_DISTANCE_MILES = 0.35;

export interface CustomerNearbyInput {
  status: string;
  driverId: string | null;
  assignedDriverId: string | null;
  driverLat: number | string | null;
  driverLng: number | string | null;
  driverLocationAt: Date | string | null;
  customerLat: number | string | null;
  customerLng: number | string | null;
}

function coordinate(value: number | string | null, limit: number): number | null {
  if (value === null || (typeof value === 'string' && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= limit ? number : null;
}

/** Physical proximity only: this must never be presented as a road-route ETA. */
export function customerNearbyEvidence(input: CustomerNearbyInput, now = Date.now()) {
  if (input.status !== 'en_route' || !input.driverId || input.driverId !== input.assignedDriverId) return null;
  const locationAt = input.driverLocationAt instanceof Date
    ? input.driverLocationAt.getTime() : Date.parse(input.driverLocationAt ?? '');
  if (!Number.isFinite(now) || !Number.isFinite(locationAt) || locationAt < now - CUSTOMER_NEARBY_MAX_AGE_MS || locationAt > now + 10_000) return null;
  const driverLat = coordinate(input.driverLat, 90);
  const driverLng = coordinate(input.driverLng, 180);
  const customerLat = coordinate(input.customerLat, 90);
  const customerLng = coordinate(input.customerLng, 180);
  if (driverLat === null || driverLng === null || customerLat === null || customerLng === null
    || (driverLat === 0 && driverLng === 0) || (customerLat === 0 && customerLng === 0)) return null;
  const radians = Math.PI / 180;
  const halfLat = (customerLat - driverLat) * radians / 2;
  const halfLng = (customerLng - driverLng) * radians / 2;
  const a = Math.sin(halfLat) ** 2 + Math.cos(driverLat * radians) * Math.cos(customerLat * radians) * Math.sin(halfLng) ** 2;
  const distanceMiles = 3958.7613 * 2 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, a))));
  if (distanceMiles > CUSTOMER_NEARBY_DISTANCE_MILES) return null;
  return { distanceMiles, driverLocationAt: new Date(locationAt).toISOString() };
}
