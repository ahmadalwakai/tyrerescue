import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings, drivers, trackingSessions, users } from '@/lib/db/schema';
import { getDirections } from '@/lib/mapbox';
import { latestDriverLocation } from '@/lib/tracking/location-sample';
import { customerLiveActivitiesConfigured, sendCustomerLiveActivity } from './apns';
import { buildCustomerLiveActivityState, LIVE_ACTIVITY_TERMINAL_STATUSES } from './state';
import { authorizeCustomerLiveActivities, claimCustomerLiveActivities, revokeCustomerLiveActivity } from './store';

export async function dispatchCustomerLiveActivity(bookingId: string) {
  if (!customerLiveActivitiesConfigured()) return;
  try {
    const [booking] = await db.select({ id: bookings.id, status: bookings.status, driverId: bookings.driverId, lat: bookings.lat, lng: bookings.lng })
      .from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!booking) return;
    const subscriptions = await claimCustomerLiveActivities(bookingId, booking.status);
    if (!subscriptions.length) return;
    const now = Date.now();
    const terminal = LIVE_ACTIVITY_TERMINAL_STATUSES.has(booking.status);
    let driverName: string | null = null;
    let location: ReturnType<typeof latestDriverLocation> | null = null;
    let estimatedArrivalAt: string | null = null;
    if (!terminal && booking.driverId) {
      const [driver] = await db.select({ lat: drivers.currentLat, lng: drivers.currentLng, at: drivers.locationAt, name: users.name })
        .from(drivers).leftJoin(users, eq(users.id, drivers.userId)).where(eq(drivers.id, booking.driverId)).limit(1);
      const [tracking] = await db.select({ lat: trackingSessions.lastLatitude, lng: trackingSessions.lastLongitude, at: trackingSessions.lastUpdatedAt })
        .from(trackingSessions).where(eq(trackingSessions.bookingId, bookingId)).limit(1);
      driverName = driver?.name ?? null;
      location = latestDriverLocation([
        { lat: driver?.lat, lng: driver?.lng, updatedAt: driver?.at },
        { lat: tracking?.lat, lng: tracking?.lng, updatedAt: tracking?.at },
      ]);
      if (booking.status === 'en_route' && location && now - location.updatedAt.getTime() <= 180_000 && location.updatedAt.getTime() <= now + 30_000) {
        const destination = { lat: Number(booking.lat), lng: Number(booking.lng) };
        if (Number.isFinite(destination.lat) && Math.abs(destination.lat) <= 90 && Number.isFinite(destination.lng) && Math.abs(destination.lng) <= 180) {
          const route = await getDirections(location, destination);
          if (route && Number.isFinite(route.duration) && route.duration >= 0 && route.duration <= 86_400) {
            estimatedArrivalAt = new Date(now + route.duration * 1000).toISOString();
          }
        }
      }
    }
    // Recheck after the route lookup so a completion/reassignment cannot publish an obsolete journey.
    const [current] = await db.select({ status: bookings.status, driverId: bookings.driverId }).from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!current) return;
    const sameJourney = current.driverId === booking.driverId && current.status === booking.status;
    const state = buildCustomerLiveActivityState({ status: current.status, driverName: sameJourney ? driverName : null,
      driverLocationAt: sameJourney ? location?.updatedAt.toISOString() : null, estimatedArrivalAt: sameJourney ? estimatedArrivalAt : null }, sameJourney ? now : Date.now());
    const authorized = await authorizeCustomerLiveActivities(subscriptions);
    await Promise.allSettled(authorized.map(async subscription => {
      const end = LIVE_ACTIVITY_TERMINAL_STATUSES.has(current.status) || Date.parse(String(subscription.expires_at)) <= Date.now();
      const result = await sendCustomerLiveActivity({ pushToken: subscription.push_token, environment: subscription.environment, state, end });
      if (result.expired || (end && result.delivered)) await revokeCustomerLiveActivity(subscription.activity_id, subscription.push_token);
    }));
  } catch {
    // Never log activity tokens, booking capabilities, APNs credentials or coordinates.
    console.error('[customer-live-activity] update unavailable');
  }
}
