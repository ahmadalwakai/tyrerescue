import 'server-only';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { sendAdminExpoPushWithResult } from '@/lib/notifications/expo-admin-push';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Deliberate allowlist: incomplete drafts, failures and terminal jobs never page staff.
const ACTIVE_STATUSES = ['awaiting_payment', 'paid', 'deposit_paid', 'confirmed', 'assigned', 'driver_assigned', 'en_route', 'arrived', 'in_progress'];
const ACTIVE_SQL = sql.join(ACTIVE_STATUSES.map((status) => sql`${status}`), sql`, `);

export class BookingOperationError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

interface BookingRow extends Record<string, unknown> { id: string; ref_number: string; status: string; booking_type: string; driver_id: string | null }
interface OperationRow extends Record<string, unknown> {
  owner_user_id: string | null; owner_name: string | null; claimed_at: Date | string | null;
  response_due_at: Date | string | null; escalated_at: Date | string | null; version: number;
}

function iso(value: Date | string | null): string | null { return value ? new Date(value).toISOString() : null; }

async function findBooking(ref: string): Promise<BookingRow> {
  if (!ref || ref.length > 40) throw new BookingOperationError('Invalid booking reference.');
  const result = await db.execute(sql`SELECT id, ref_number, status, booking_type, driver_id FROM bookings WHERE ref_number = ${ref} LIMIT 1`);
  const booking = result.rows[0] as BookingRow | undefined;
  if (!booking) throw new BookingOperationError('Booking not found.', 404);
  return booking;
}

async function ensureOperation(bookingId: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO admin_booking_operations (booking_id, response_due_at)
    SELECT b.id, CASE WHEN b.booking_type = 'emergency' AND b.created_at >= s.activated_at
      THEN b.created_at + s.response_minutes * INTERVAL '1 minute' ELSE NULL END
    FROM bookings b CROSS JOIN admin_booking_operation_settings s
    WHERE b.id = ${bookingId}::uuid AND s.singleton = TRUE
    ON CONFLICT (booking_id) DO NOTHING
  `);
}

export async function getBookingOperations(ref: string, currentUserId: string) {
  const booking = await findBooking(ref);
  await ensureOperation(booking.id);
  const [operationResult, adminsResult, settingsResult] = await Promise.all([
    db.execute(sql`SELECT o.owner_user_id, u.name AS owner_name, o.claimed_at, o.response_due_at, o.escalated_at, o.version
      FROM admin_booking_operations o LEFT JOIN users u ON u.id = o.owner_user_id WHERE o.booking_id = ${booking.id}::uuid`),
    db.execute(sql`SELECT id, name FROM users WHERE role = 'admin' AND email_verified = TRUE ORDER BY name, id LIMIT 100`),
    db.execute(sql`SELECT response_minutes FROM admin_booking_operation_settings WHERE singleton = TRUE`),
  ]);
  const operation = operationResult.rows[0] as OperationRow | undefined;
  if (!operation) throw new BookingOperationError('Booking operations are not ready. Retry shortly.', 503);
  return {
    bookingId: booking.id, refNumber: booking.ref_number, status: booking.status,
    canManage: ACTIVE_STATUSES.includes(booking.status), currentUserId,
    defaultResponseMinutes: Number(settingsResult.rows[0]?.response_minutes ?? 2),
    operation: {
      ownerUserId: operation.owner_user_id, ownerName: operation.owner_name,
      claimedAt: iso(operation.claimed_at), responseDueAt: iso(operation.response_due_at),
      escalatedAt: iso(operation.escalated_at), version: Number(operation.version),
    },
    admins: adminsResult.rows.map((row) => ({ id: String(row.id), name: String(row.name) })),
  };
}

export type BookingOperationAction = 'claim' | 'transfer' | 'release' | 'deadline';

export async function updateBookingOperations(ref: string, currentUserId: string, input: Record<string, unknown>) {
  const { action, version } = input;
  if (!['claim', 'transfer', 'release', 'deadline'].includes(String(action)) || !Number.isInteger(version) || Number(version) < 0) {
    throw new BookingOperationError('A valid action and current version are required.');
  }
  const booking = await findBooking(ref);
  await ensureOperation(booking.id);
  const ownerId = action === 'claim' ? currentUserId : action === 'transfer' ? input.ownerUserId : null;
  if ((action === 'claim' || action === 'transfer') && (typeof ownerId !== 'string' || !UUID.test(ownerId))) {
    throw new BookingOperationError('Choose an administrator.');
  }
  const minutes = action === 'deadline' ? input.responseMinutes : null;
  if (action === 'deadline' && (!Number.isInteger(minutes) || Number(minutes) < 1 || Number(minutes) > 60)) {
    throw new BookingOperationError('Choose a response time between 1 and 60 minutes.');
  }
  // Lock the booking too: terminal status updates and responsibility changes
  // cannot both use the same stale pre-mutation booking status.
  const changed = await db.execute(sql`
    WITH active_booking AS (
      SELECT id FROM bookings WHERE id = ${booking.id}::uuid AND status IN (${ACTIVE_SQL}) FOR UPDATE
    )
    UPDATE admin_booking_operations o SET
      owner_user_id = ${ownerId}::uuid,
      claimed_at = CASE WHEN ${ownerId}::uuid IS NULL THEN NULL ELSE NOW() END,
      response_due_at = CASE WHEN ${ownerId}::uuid IS NOT NULL THEN NULL
        ELSE NOW() + COALESCE(${minutes}::integer, (SELECT response_minutes FROM admin_booking_operation_settings WHERE singleton = TRUE)) * INTERVAL '1 minute' END,
      escalated_at = NULL, escalation_token = NULL, escalation_lease_until = NULL,
      escalation_attempts = 0, version = o.version + 1, updated_at = NOW(), updated_by = ${currentUserId}::uuid
    FROM active_booking b
    WHERE o.booking_id = b.id AND o.version = ${version}
      AND (${action} <> 'claim' OR o.owner_user_id IS NULL OR o.owner_user_id = ${currentUserId}::uuid)
      AND (${action} <> 'deadline' OR o.owner_user_id IS NULL)
      AND (${action} <> 'transfer' OR o.owner_user_id = ${currentUserId}::uuid)
      AND (${action} <> 'release' OR o.owner_user_id = ${currentUserId}::uuid)
      AND (${ownerId}::uuid IS NULL OR EXISTS (SELECT 1 FROM users target WHERE target.id = ${ownerId}::uuid AND target.role = 'admin' AND target.email_verified = TRUE))
      AND EXISTS (SELECT 1 FROM users actor WHERE actor.id = ${currentUserId}::uuid AND actor.role = 'admin' AND actor.email_verified = TRUE)
    RETURNING o.booking_id
  `);
  if (!changed.rows.length) throw new BookingOperationError('This booking changed or is managed by another administrator. Refresh and try again.', 409);
  if (action === 'transfer') {
    await sendAdminExpoPushWithResult({
      title: 'A booking has been transferred to you',
      body: `${booking.ref_number} now needs your follow-up. Open Bookings to review.`,
      data: { type: 'booking_responsibility', bookingId: booking.id, refNumber: booking.ref_number },
      recipientUserIds: [String(ownerId)], ttl: 600,
    });
  }
  return getBookingOperations(ref, currentUserId);
}

/** Called by the authenticated server cron; no phone polling is required. */
export async function processBookingEscalations(now = new Date()) {
  // A removed administrator must not leave a booking permanently claimed.
  // Offline status alone does not release someone who is legitimately working.
  await db.execute(sql`UPDATE admin_booking_operations o SET owner_user_id = NULL, claimed_at = NULL,
    response_due_at = ${now.toISOString()}::timestamptz + (SELECT response_minutes FROM admin_booking_operation_settings WHERE singleton = TRUE) * INTERVAL '1 minute',
    escalated_at = NULL, escalation_token = NULL, escalation_lease_until = NULL, escalation_attempts = 0,
    version = version + 1, updated_at = ${now.toISOString()}::timestamptz, updated_by = NULL
    WHERE o.owner_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = o.owner_user_id AND u.role = 'admin' AND u.email_verified = TRUE)
      AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = o.booking_id AND b.status IN (${ACTIVE_SQL}) AND b.driver_id IS NULL)`);
  // Seed only new confirmed emergencies. An activation timestamp prevents an
  // existing production backlog receiving a wave of unrelated notifications.
  await db.execute(sql`
    INSERT INTO admin_booking_operations (booking_id, response_due_at)
    SELECT b.id, b.created_at + s.response_minutes * INTERVAL '1 minute'
    FROM bookings b CROSS JOIN admin_booking_operation_settings s
    WHERE s.singleton = TRUE AND b.created_at >= s.activated_at AND b.booking_type = 'emergency'
      AND b.status IN (${ACTIVE_SQL}) AND b.driver_id IS NULL
    ON CONFLICT (booking_id) DO NOTHING
  `);
  const leased = await db.execute(sql`
    WITH due AS (
      SELECT o.booking_id FROM admin_booking_operations o JOIN bookings b ON b.id = o.booking_id
      WHERE o.owner_user_id IS NULL AND o.response_due_at <= ${now.toISOString()}::timestamptz
        AND o.escalated_at IS NULL AND o.escalation_attempts < 5
        AND (o.escalation_lease_until IS NULL OR o.escalation_lease_until <= ${now.toISOString()}::timestamptz)
        AND b.status IN (${ACTIVE_SQL}) AND b.driver_id IS NULL
      ORDER BY o.response_due_at LIMIT 8 FOR UPDATE OF o SKIP LOCKED
    )
    UPDATE admin_booking_operations o SET escalation_token = gen_random_uuid(),
      escalation_lease_until = ${now.toISOString()}::timestamptz + INTERVAL '2 minutes', escalation_attempts = o.escalation_attempts + 1
    FROM due WHERE o.booking_id = due.booking_id RETURNING o.booking_id, o.escalation_token
  `);
  let accepted = 0;
  for (const lease of leased.rows) {
    const latest = await db.execute(sql`SELECT b.ref_number FROM admin_booking_operations o JOIN bookings b ON b.id = o.booking_id
      WHERE o.booking_id = ${lease.booking_id}::uuid AND o.escalation_token = ${lease.escalation_token}::uuid
        AND o.owner_user_id IS NULL AND b.driver_id IS NULL AND b.status IN (${ACTIVE_SQL})`);
    if (!latest.rows.length) continue;
    const refNumber = String(latest.rows[0].ref_number);
    const result = await sendAdminExpoPushWithResult({
      title: 'Urgent booking needs an operator',
      body: `${refNumber} has not been accepted. Open Bookings and take responsibility.`,
      data: { type: 'booking_escalation', bookingId: lease.booking_id, refNumber, urgent: true },
      channelId: 'urgent_bookings_v3', ttl: 300, platforms: ['ios'],
    });
    const delivered = result.accepted > 0;
    await db.execute(sql`UPDATE admin_booking_operations SET
      escalated_at = CASE WHEN ${delivered} THEN ${now.toISOString()}::timestamptz ELSE NULL END,
      escalation_lease_until = CASE WHEN ${delivered} THEN NULL ELSE ${now.toISOString()}::timestamptz + INTERVAL '1 minute' END,
      escalation_token = NULL
      WHERE booking_id = ${lease.booking_id}::uuid AND escalation_token = ${lease.escalation_token}::uuid`);
    if (delivered) accepted += 1;
  }
  return { examined: leased.rows.length, accepted };
}
