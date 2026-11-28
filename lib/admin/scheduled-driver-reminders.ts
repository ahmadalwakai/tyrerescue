import 'server-only';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { sendAdminExpoPushWithResult } from '@/lib/notifications/expo-admin-push';

export const SCHEDULED_DRIVER_REMINDER_MINUTES = 90;
const MAX_ATTEMPTS = 12;
const BATCH_SIZE = 10;

interface ReminderBooking {
  id: string;
  ref_number: string;
  scheduled_at: string | Date;
  source_app: string;
}

// Include confirmed and cash bookings as well as paid appointments. Drafts,
// cancelled/refunded work and jobs already being carried out are ineligible.
const eligibleBooking = sql`b.booking_type = 'scheduled' AND b.driver_id IS NULL
  AND b.status IN ('confirmed', 'paid', 'deposit_paid', 'awaiting_payment', 'driver_assigned')`;

export async function processScheduledDriverReminders(now = new Date()) {
  const nowIso = now.toISOString();
  const endIso = new Date(now.getTime() + SCHEDULED_DRIVER_REMINDER_MINUTES * 60_000).toISOString();
  const candidates = await db.execute(sql`
    SELECT b.id, b.ref_number, b.scheduled_at, b.source_app FROM bookings b
    LEFT JOIN admin_scheduled_driver_reminders r
      ON r.booking_id = b.id AND r.scheduled_at = b.scheduled_at
    WHERE ${eligibleBooking} AND b.scheduled_at > ${nowIso}::timestamptz
      AND b.scheduled_at <= ${endIso}::timestamptz
      AND (r.booking_id IS NULL OR (r.state <> 'sent' AND r.attempts < ${MAX_ATTEMPTS}
        AND r.next_attempt_at <= ${nowIso}::timestamptz
        AND (r.lease_until IS NULL OR r.lease_until <= ${nowIso}::timestamptz)))
    ORDER BY b.scheduled_at, b.id LIMIT ${BATCH_SIZE}
  `);
  let accepted = 0;
  let retry = 0;
  for (const booking of candidates.rows as unknown as ReminderBooking[]) {
    const scheduledAt = new Date(booking.scheduled_at).toISOString();
    const leaseId = randomUUID();
    const leaseUntil = new Date(now.getTime() + 3 * 60_000).toISOString();
    const claimed = await db.execute(sql`
      INSERT INTO admin_scheduled_driver_reminders
        (booking_id, scheduled_at, state, attempts, lease_id, lease_until, next_attempt_at, updated_at)
      SELECT b.id, b.scheduled_at, 'sending', 1, ${leaseId}::uuid,
        ${leaseUntil}::timestamptz, ${nowIso}::timestamptz, ${nowIso}::timestamptz
      FROM bookings b WHERE b.id = ${booking.id}::uuid AND ${eligibleBooking}
        AND b.scheduled_at = ${scheduledAt}::timestamptz
        AND b.scheduled_at > ${nowIso}::timestamptz AND b.scheduled_at <= ${endIso}::timestamptz
      ON CONFLICT (booking_id, scheduled_at) DO UPDATE SET
        state = 'sending', attempts = admin_scheduled_driver_reminders.attempts + 1,
        lease_id = EXCLUDED.lease_id, lease_until = EXCLUDED.lease_until, updated_at = EXCLUDED.updated_at
      WHERE admin_scheduled_driver_reminders.state <> 'sent'
        AND admin_scheduled_driver_reminders.attempts < ${MAX_ATTEMPTS}
        AND admin_scheduled_driver_reminders.next_attempt_at <= ${nowIso}::timestamptz
        AND (admin_scheduled_driver_reminders.lease_until IS NULL
          OR admin_scheduled_driver_reminders.lease_until <= ${nowIso}::timestamptz)
      RETURNING attempts
    `);
    if (!claimed.rows.length) continue;

    // Assignment, cancellation and rescheduling can race a cron invocation.
    // Re-read the source booking immediately before calling the push relay.
    const current = await db.execute(sql`SELECT b.id FROM bookings b
      WHERE b.id = ${booking.id}::uuid AND ${eligibleBooking}
        AND b.scheduled_at = ${scheduledAt}::timestamptz AND b.scheduled_at > ${nowIso}::timestamptz`);
    let delivered = false;
    try {
      if (current.rows.length) {
        const time = new Date(scheduledAt).toLocaleString('en-GB', {
          timeZone: 'Europe/London', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
        });
        const result = await sendAdminExpoPushWithResult({
          title: 'Assign a driver — scheduled booking',
          body: `${booking.ref_number} starts ${time}. No driver is assigned. Open the booking to assign one.`,
          sound: 'default', channelId: 'urgent_bookings_v3', platforms: ['ios'],
          ttl: Math.max(1, Math.min(600, Math.floor((new Date(scheduledAt).getTime() - now.getTime()) / 1000))),
          data: { type: 'scheduled_driver_assignment', bookingId: booking.id,
            refNumber: booking.ref_number, sourceApp: booking.source_app,
            scheduledAt, reminderMinutes: SCHEDULED_DRIVER_REMINDER_MINUTES,
            eventId: `scheduled-driver:${booking.id}:${scheduledAt}` },
        });
        // Never replay the entire broadcast after any device accepted it.
        delivered = result.accepted > 0;
      }
    } catch {
      console.error('[scheduled-driver-reminders] push relay unavailable');
    }
    const nextAttempt = new Date(now.getTime() + 60_000 * Math.min(10, 2 ** (Number(claimed.rows[0].attempts) - 1))).toISOString();
    await db.execute(sql`UPDATE admin_scheduled_driver_reminders SET
      state = ${delivered ? 'sent' : 'pending'}, accepted_at = ${delivered ? nowIso : null}::timestamptz,
      lease_id = NULL, lease_until = NULL, next_attempt_at = ${nextAttempt}::timestamptz,
      updated_at = ${nowIso}::timestamptz
      WHERE booking_id = ${booking.id}::uuid AND scheduled_at = ${scheduledAt}::timestamptz
        AND lease_id = ${leaseId}::uuid`);
    if (delivered) accepted++; else retry++;
  }
  return { checked: candidates.rows.length, accepted, retry };
}
