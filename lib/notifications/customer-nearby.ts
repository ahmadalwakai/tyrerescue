import 'server-only';
import { and, asc, eq, gte, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings, drivers } from '@/lib/db/schema';
import { notifyCustomerBookingStatus } from './customer-push';
import { CUSTOMER_NEARBY_MAX_AGE_MS, customerNearbyEvidence } from './customer-nearby-policy';

/**
 * Reads the current assignment and accepted primary GPS, never a customer's
 * tracking poll. The durable outbox owns deduplication across fixes and workers.
 * When disabled, do not fall back to non-deduplicated direct push delivery.
 */
export async function notifyCustomerDriverNearby(driverId?: string, bookingId?: string, limit = 5): Promise<number> {
  if (process.env.CUSTOMER_PUSH_OUTBOX_ENABLED !== 'true') return 0;
  const now = Date.now();
  const rows = await db.select({
    bookingId: bookings.id,
    ref: bookings.refNumber,
    status: bookings.status,
    assignedDriverId: bookings.driverId,
    driverId: drivers.id,
    driverLat: drivers.currentLat,
    driverLng: drivers.currentLng,
    driverLocationAt: drivers.locationAt,
    customerLat: bookings.lat,
    customerLng: bookings.lng,
  }).from(bookings).innerJoin(drivers, eq(bookings.driverId, drivers.id))
    .where(and(eq(bookings.status, 'en_route'),
      gte(drivers.locationAt, new Date(now - CUSTOMER_NEARBY_MAX_AGE_MS)),
      lte(drivers.locationAt, new Date(now + 10_000)),
      ...(driverId ? [eq(drivers.id, driverId)] : []),
      ...(bookingId ? [eq(bookings.id, bookingId)] : [])))
    .orderBy(asc(drivers.locationAt))
    .limit(Math.max(1, Math.min(40, Math.floor(limit) || 5)));

  let queued = 0;
  for (const row of rows) {
    // Defence in depth if a caller or mock supplies a row outside the query.
    if ((driverId && row.driverId !== driverId) || (bookingId && row.bookingId !== bookingId)) continue;
    const evidence = customerNearbyEvidence(row, Date.now());
    if (!evidence) continue;
    const accepted = await notifyCustomerBookingStatus({
      bookingId: row.bookingId,
      status: 'driver_nearby',
      eventKey: `driver_nearby:${row.bookingId}:${row.driverId}`,
      title: 'Your driver is nearby',
      body: 'Your driver is close to your location. Open tracking for the latest update.',
      data: {
        type: 'booking_update',
        status: 'driver_nearby',
        ref: row.ref,
        driverId: row.driverId,
        driverLocationAt: evidence.driverLocationAt,
        url: `tyrerescue://track?ref=${encodeURIComponent(row.ref)}`,
      },
    });
    if (accepted) queued += 1;
  }
  return queued;
}

/** Catch up a missed post-response evaluation while its GPS evidence is fresh. */
export function sweepCustomerNearbyNotifications(limit = 40) {
  return notifyCustomerDriverNearby(undefined, undefined, limit);
}
