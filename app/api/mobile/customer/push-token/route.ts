import { NextRequest, NextResponse } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { getCustomerMobileUser, unauthorizedResponse } from '../_lib';
import { authorizeCustomerBooking } from '@/lib/customer-booking-access';
import { db } from '@/lib/db';
import { bookings } from '@/lib/db/schema';

const tokenSchema = z.string().max(255).regex(/^(?:ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/);
const pushTokenSchema = z.object({
  token: tokenSchema,
  platform: z.enum(['ios', 'android']).default('ios'),
  refNumber: z.string().trim().min(3).max(30).optional(),
  notificationVersion: z.number().int().min(0).max(1).default(0),
  previousToken: tokenSchema.optional(),
});

export async function POST(request: NextRequest) {
  const parsed = pushTokenSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid push token payload' }, { status: 400 });
  const { token, platform, refNumber, notificationVersion, previousToken } = parsed.data;
  const user = await getCustomerMobileUser(request);
  if (request.headers.get('authorization') && !user) return unauthorizedResponse();
  let bookingLink: { id: string; userId: string | null; refNumber: string } | null = null;
  if (refNumber) {
    const [booking] = await db.select({ id: bookings.id, userId: bookings.userId, refNumber: bookings.refNumber })
      .from(bookings).where(eq(sql`upper(${bookings.refNumber})`, refNumber.toUpperCase())).limit(1);
    if (!booking || !(await authorizeCustomerBooking(request, booking))) {
      return NextResponse.json({ error: 'Booking access is required' }, { status: 403 });
    }
    bookingLink = booking;
  }
  if (!user && !bookingLink) return unauthorizedResponse();
  // Keep registration compatible with the existing database until the reviewed
  // notification migration and worker are enabled together.
  const upgraded = process.env.CUSTOMER_PUSH_OUTBOX_ENABLED === 'true';
  const versionColumn = upgraded ? sql`, notification_version` : sql``;
  const versionValue = upgraded ? sql`, ${notificationVersion}` : sql``;
  const versionUpdate = upgraded ? sql`, notification_version = EXCLUDED.notification_version` : sql``;
  // An account may retire its previous device binding. A guest capability may
  // transfer only its own booking subscription, never all bookings on a token.
  const cleanup = previousToken && previousToken !== token ? sql`, retired AS (
    UPDATE customer_push_tokens SET is_active = false, updated_at = NOW()
    WHERE token = ${previousToken} AND user_id = ${user?.id ?? null}::uuid AND EXISTS (SELECT 1 FROM device)
    RETURNING id
  ), removed AS (
    DELETE FROM customer_push_subscriptions
    WHERE push_token_id IN (SELECT id FROM retired)
      OR (EXISTS (SELECT 1 FROM device) AND ${user?.id ?? null}::uuid IS NULL
        AND booking_id = ${bookingLink?.id ?? null}::uuid AND owner_user_id IS NULL
        AND push_token_id IN (SELECT id FROM customer_push_tokens
          WHERE token = ${previousToken} AND user_id IS NULL))
  )` : sql``;
  // One PostgreSQL statement is atomic and works with the Neon HTTP driver.
  const saved = await db.execute(sql`
    WITH locked_users AS MATERIALIZED (
      SELECT id, role, customer_suspended_at, customer_session_version FROM users
      WHERE id = ${user?.id ?? null}::uuid OR id = ${bookingLink?.userId ?? null}::uuid
      ORDER BY id FOR UPDATE
    ), allowed AS (
      SELECT 1 WHERE (${user?.id ?? null}::uuid IS NULL OR EXISTS (
        SELECT 1 FROM locked_users WHERE id = ${user?.id ?? null}::uuid AND role = 'customer'
          AND customer_suspended_at IS NULL AND customer_session_version = ${user?.customerSessionVersion ?? 0}
      )) AND (${bookingLink?.id ?? null}::uuid IS NULL OR EXISTS (
        SELECT 1 FROM bookings b WHERE b.id = ${bookingLink?.id ?? null}::uuid
          AND b.user_id IS NOT DISTINCT FROM ${bookingLink?.userId ?? null}::uuid
          AND (b.user_id IS NULL OR EXISTS (SELECT 1 FROM locked_users u
            WHERE u.id = b.user_id AND u.role = 'customer' AND u.customer_suspended_at IS NULL))
      ))
    ), device AS (
      INSERT INTO customer_push_tokens (user_id, token, platform, is_active, customer_session_version${versionColumn})
      SELECT ${user?.id ?? null}::uuid, ${token}, ${platform}, true,
        ${user ? user.customerSessionVersion ?? 0 : null}::integer${versionValue} FROM allowed
      ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, booking_id = NULL,
        last_ref_number = NULL, platform = EXCLUDED.platform, is_active = true, updated_at = NOW(),
        customer_session_version = EXCLUDED.customer_session_version${versionUpdate}
      RETURNING id
    )${cleanup}, subscribed AS (
    INSERT INTO customer_push_subscriptions (push_token_id, booking_id, owner_user_id)
    SELECT device.id, ${bookingLink?.id ?? null}::uuid, ${user?.id ?? null}::uuid FROM device
    WHERE ${bookingLink?.id ?? null}::uuid IS NOT NULL
    ON CONFLICT (push_token_id, booking_id) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id
    ) SELECT id FROM device
  `);
  if (!saved.rows.length) return user ? unauthorizedResponse() : NextResponse.json({ error: 'Booking access is required' }, { status: 403 });
  return NextResponse.json({ ok: true });
}

export async function DELETE(request: NextRequest) {
  const user = await getCustomerMobileUser(request);
  if (!user) return unauthorizedResponse();
  const parsed = z.object({ token: tokenSchema }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'The current device token is required' }, { status: 400 });
  await db.execute(sql`
    WITH target AS (
      SELECT id FROM customer_push_tokens WHERE user_id = ${user.id}::uuid AND token = ${parsed.data.token} FOR UPDATE
    ), removed AS (
      DELETE FROM customer_push_subscriptions WHERE push_token_id IN (SELECT id FROM target)
    )
    UPDATE customer_push_tokens SET user_id = NULL, booking_id = NULL, last_ref_number = NULL,
      is_active = false, updated_at = NOW() WHERE id IN (SELECT id FROM target)
  `);
  return NextResponse.json({ ok: true });
}
