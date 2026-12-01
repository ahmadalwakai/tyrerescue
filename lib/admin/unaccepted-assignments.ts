import 'server-only';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { createAdminNotification } from '@/lib/notifications';
import { sendAdminExpoPush } from '@/lib/notifications/expo-admin-push';

/** A scheduled job matters once it is this close; earlier, the driver has time. */
export const SCHEDULED_ACCEPTANCE_WINDOW_HOURS = 3;
const UPDATE_TYPE = 'driver_not_accepted';
const BATCH_SIZE = 10;

interface UnacceptedAssignment {
  id: string;
  ref_number: string;
  assigned_at: string | Date;
  booking_type: string;
  scheduled_at: string | Date | null;
  source_app: string | null;
  driver_name: string | null;
}

/**
 * Alert staff when the assigned driver has not accepted a job by its
 * acceptance deadline.
 *
 * The deadline was written on every assignment but nothing acted on it: with
 * the driver's phone off, an emergency job sat "assigned" until someone
 * happened to look (the stale-assignment email runs once a night).
 *
 * One alert per assignment: the notification row itself is the record, keyed
 * by the assignment time, so reassigning the job starts a fresh watch. A
 * scheduled job is only chased once it is within a few hours.
 */
export async function processUnacceptedAssignments(now = new Date()) {
  const nowIso = now.toISOString();
  const candidates = await db.execute(sql`
    SELECT b.id, b.ref_number, b.assigned_at, b.booking_type, b.scheduled_at, b.source_app,
           u.name AS driver_name
      FROM bookings b
      LEFT JOIN drivers d ON d.id = b.driver_id
      LEFT JOIN users u ON u.id = d.user_id
     WHERE b.status = 'driver_assigned'
       AND b.driver_id IS NOT NULL
       AND b.accepted_at IS NULL
       AND b.assigned_at IS NOT NULL
       AND b.acceptance_deadline IS NOT NULL
       AND b.acceptance_deadline <= ${nowIso}::timestamptz
       AND (
         (b.booking_type = 'emergency'
            AND b.assigned_at > ${nowIso}::timestamptz - INTERVAL '6 hours')
         OR (b.booking_type <> 'emergency'
            AND b.scheduled_at IS NOT NULL
            AND b.scheduled_at > ${nowIso}::timestamptz - INTERVAL '1 hour'
            AND b.scheduled_at <= ${nowIso}::timestamptz
              + make_interval(hours => ${SCHEDULED_ACCEPTANCE_WINDOW_HOURS}::int))
       )
       AND NOT EXISTS (
         SELECT 1 FROM admin_notifications n
          WHERE n.entity_type = 'booking'
            AND n.entity_id = b.id::text
            AND n.metadata->>'updateType' = ${UPDATE_TYPE}
            AND (n.metadata->>'assignedAtMs')::bigint
              = floor(extract(epoch FROM b.assigned_at) * 1000)::bigint
       )
     ORDER BY b.assigned_at
     LIMIT ${BATCH_SIZE}
  `);

  let alerted = 0;
  for (const booking of candidates.rows as unknown as UnacceptedAssignment[]) {
    const assignedAtMs = new Date(booking.assigned_at).getTime();
    const minutes = Math.max(1, Math.round((now.getTime() - assignedAtMs) / 60_000));
    const driver = booking.driver_name?.trim() || 'The assigned driver';
    const title = booking.booking_type === 'emergency'
      ? 'Emergency job not accepted'
      : 'Driver has not accepted';
    const when = booking.booking_type !== 'emergency' && booking.scheduled_at
      ? ` It is booked for ${new Date(booking.scheduled_at).toLocaleString('en-GB', {
          timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit',
        })}.`
      : '';
    const body = `${driver} has not accepted ${booking.ref_number} (assigned ${minutes} min ago).${when} Call them or reassign the job.`;

    // The row is what stops a repeat, so only push once it is saved.
    const saved = await createAdminNotification({
      type: 'booking.updated',
      title,
      body,
      entityType: 'booking',
      entityId: booking.id,
      link: `/admin/bookings/${booking.ref_number}`,
      severity: 'critical',
      metadata: {
        refNumber: booking.ref_number,
        updateType: UPDATE_TYPE,
        assignedAtMs,
        important: true,
        adminPath: `/admin/bookings/${booking.ref_number}`,
      },
    });
    if (!saved) continue;
    alerted += 1;

    try {
      await sendAdminExpoPush({
        title,
        body,
        sound: 'default',
        channelId: 'urgent_bookings_v3',
        ttl: 600,
        data: {
          type: UPDATE_TYPE,
          bookingId: booking.id,
          refNumber: booking.ref_number,
          sourceApp: booking.source_app,
          eventId: `driver-not-accepted:${booking.id}:${assignedAtMs}`,
        },
      });
    } catch {
      console.error('[unaccepted-assignments] push relay unavailable');
    }
  }
  return { checked: candidates.rows.length, alerted };
}
