// Assigns every open stop of a day route to one driver. Per booking it does what
// the single-booking assign route does for the customer (status, history, email,
// push), but the driver gets one "route assigned" notification instead of a
// full-screen job alert per stop.
import { and, asc, eq } from 'drizzle-orm';
import { db, bookings, bookingStatusHistory, drivers, driverRoutes, driverRouteStops, users } from '@/lib/db';
import { canAssignDriverFromStatus, isActiveAssignmentStatus } from '@/lib/bookings/assignment-status';
import { notifyDriverJobRemoved } from '@/lib/bookings/job-change-notifications';
import { getCustomerTrackingOrigin } from '@/lib/config/message-brand';
import { buildCustomerBookingTrackingUrl } from '@/lib/customer-booking-access';
import { createNotificationAndSend } from '@/lib/email/resend';
import { driverAssigned } from '@/lib/email/templates';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { sendDriverPushNotification } from '@/lib/notifications/driver-push';
import { executeTransition } from '@/lib/state-machine';
import { RouteError, getRouteRow, isUuid, londonDayRange } from './day-routes';

export type StopAssignmentOutcome = 'assigned' | 'reassigned' | 'unchanged' | 'skipped';

export interface StopAssignmentResult {
  bookingId: string;
  refNumber: string;
  outcome: StopAssignmentOutcome;
  /** Why a stop was skipped, in words an admin can act on. */
  reason?: string;
}

export interface RouteAssignmentResult {
  routeId: string;
  date: string;
  driverId: string;
  driverName: string;
  results: StopAssignmentResult[];
  assigned: number;
  skipped: number;
  driverNotified: boolean;
}

const SKIP_REASONS: Record<string, string> = {
  en_route: 'The current driver is already on the way',
  arrived: 'The current driver has arrived',
  in_progress: 'The job is in progress',
  completed: 'The job is completed',
};

const formatLondon = (value: Date, options: Intl.DateTimeFormatOptions): string => value.toLocaleString('en-GB', { timeZone: 'Europe/London', ...options });

export async function assignRouteToDriver(input: { routeId: string; driverId?: unknown; admin: { id: string } }): Promise<RouteAssignmentResult> {
  const route = await getRouteRow(input.routeId);
  const driverId = input.driverId === undefined || input.driverId === null || input.driverId === '' ? route.driverId : input.driverId;
  if (!isUuid(driverId)) throw new RouteError('Choose a driver for this route first', 400);

  const [driver] = await db
    .select({ id: drivers.id, userId: drivers.userId, name: users.name, phone: users.phone, suspendedAt: users.staffSuspendedAt })
    .from(drivers)
    .innerJoin(users, eq(drivers.userId, users.id))
    .where(eq(drivers.id, driverId))
    .limit(1);
  if (!driver) throw new RouteError('Driver not found', 404);
  if (driver.suspendedAt) throw new RouteError('This driver is suspended. Reactivate them before assigning a route.', 409);

  if (driverId !== route.driverId) {
    const [taken] = await db
      .select({ id: driverRoutes.id })
      .from(driverRoutes)
      .where(and(eq(driverRoutes.routeDate, route.routeDate), eq(driverRoutes.driverId, driverId)))
      .limit(1);
    if (taken && taken.id !== route.id) throw new RouteError('This driver already has a route on that day. Add the stops to it instead.', 409);
  }

  const stopRows = await db
    .select({ booking: bookings })
    .from(driverRouteStops)
    .innerJoin(bookings, eq(driverRouteStops.bookingId, bookings.id))
    .where(eq(driverRouteStops.routeId, route.id))
    .orderBy(asc(driverRouteStops.position));
  if (stopRows.length === 0) throw new RouteError('Add at least one stop before assigning the route', 400);

  const { from, to } = londonDayRange(route.routeDate);
  const results: StopAssignmentResult[] = [];

  for (const { booking } of stopRows) {
    const base = { bookingId: booking.id, refNumber: booking.refNumber };
    const scheduledAt = booking.scheduledAt;
    if (booking.bookingType !== 'scheduled' || !scheduledAt || scheduledAt < from || scheduledAt >= to) {
      results.push({ ...base, outcome: 'skipped', reason: 'No longer a scheduled booking on this day' });
      continue;
    }
    if (booking.driverId === driverId && isActiveAssignmentStatus(booking.status)) {
      results.push({ ...base, outcome: 'unchanged' });
      continue;
    }

    const now = new Date();
    const assignment = { driverId, assignedAt: now, acceptedAt: null, acceptanceDeadline: new Date(now.getTime() + 10 * 60_000), updatedAt: now };

    if (canAssignDriverFromStatus(booking.status)) {
      await db.update(bookings).set(assignment).where(eq(bookings.id, booking.id));
      const transition = await executeTransition(booking.id, 'driver_assigned', { userId: input.admin.id, role: 'admin' }, 'Driver assigned with a day route');
      if (!transition.success) {
        // Leave the booking as it was rather than assigned without the status change.
        await db.update(bookings).set({ driverId: booking.driverId, assignedAt: booking.assignedAt, acceptedAt: booking.acceptedAt, acceptanceDeadline: booking.acceptanceDeadline }).where(eq(bookings.id, booking.id));
        results.push({ ...base, outcome: 'skipped', reason: transition.error || 'The booking could not be assigned' });
        continue;
      }

      try {
        const trackingUrl = await buildCustomerBookingTrackingUrl(getCustomerTrackingOrigin(booking.sourceApp), booking);
        const email = driverAssigned({
          customerName: booking.customerName,
          driverName: driver.name || 'Your driver',
          driverPhone: driver.phone || '0333 015 2519',
          etaMinutes: undefined,
          scheduledFor: formatLondon(scheduledAt, { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }),
          trackingUrl,
          refNumber: booking.refNumber,
          sourceApp: booking.sourceApp,
        });
        await createNotificationAndSend({ to: booking.customerEmail, subject: email.subject, html: email.html, sender: email.sender, type: 'driver-assigned', userId: booking.userId, bookingId: booking.id });
      } catch (error) {
        console.error('[route-assign] customer email failed', booking.refNumber, error instanceof Error ? error.message : error);
      }
      try {
        await notifyCustomerBookingStatus({ bookingId: booking.id, status: 'driver_assigned' });
      } catch (error) {
        console.error('[route-assign] customer push failed', booking.refNumber, error instanceof Error ? error.message : error);
      }
      results.push({ ...base, outcome: 'assigned' });
      continue;
    }

    if (booking.status === 'driver_assigned') {
      // Not started yet: the job can move to the route's driver.
      await db.update(bookings).set(assignment).where(and(eq(bookings.id, booking.id), eq(bookings.status, 'driver_assigned')));
      await db.insert(bookingStatusHistory).values({
        bookingId: booking.id,
        fromStatus: booking.status,
        toStatus: booking.status,
        actorUserId: input.admin.id,
        actorRole: 'admin',
        note: 'Driver reassigned with a day route',
      });
      if (booking.driverId && booking.driverId !== driverId) {
        await notifyDriverJobRemoved({ driverId: booking.driverId, bookingId: booking.id, refNumber: booking.refNumber, addressLine: booking.addressLine, kind: 'reassigned' });
      }
      results.push({ ...base, outcome: 'reassigned' });
      continue;
    }

    results.push({ ...base, outcome: 'skipped', reason: SKIP_REASONS[booking.status] ?? `Cannot assign a booking in status ${booking.status}` });
  }

  const assigned = results.filter((result) => result.outcome === 'assigned' || result.outcome === 'reassigned').length;
  const skipped = results.filter((result) => result.outcome === 'skipped').length;
  const carried = results.filter((result) => result.outcome !== 'skipped').length;
  if (carried === 0) throw new RouteError('No stop on this route can be assigned', 409);

  const stamp = new Date();
  await db.update(driverRoutes).set({ driverId, status: 'assigned', assignedAt: stamp, assignedBy: input.admin.id, updatedAt: stamp }).where(eq(driverRoutes.id, route.id));

  let driverNotified = false;
  try {
    const dayLabel = formatLondon(londonDayRange(route.routeDate).from, { weekday: 'long', day: 'numeric', month: 'long' });
    driverNotified = await sendDriverPushNotification(
      driverId,
      `Route for ${dayLabel}`,
      `${carried} ${carried === 1 ? 'stop' : 'stops'} in order. Open the app to see your route.`,
      { type: 'route_assigned', routeId: route.id, date: route.routeDate, stops: String(carried) },
      'status_update',
    );
  } catch (error) {
    console.error('[route-assign] driver push failed', error instanceof Error ? error.message : error);
  }

  return { routeId: route.id, date: route.routeDate, driverId, driverName: driver.name, results, assigned, skipped, driverNotified };
}
