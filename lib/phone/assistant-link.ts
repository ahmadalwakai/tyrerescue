import 'server-only';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { getOutboundUrl } from '@/lib/config/site';
import { getProjectSource, TYRE_RESCUE_SOURCE_APP } from '@/lib/integrations/project-sources';
import { buildLocationSmsMessage } from '@/lib/quick-book-message-templates';
import { withQuickBookSchedule } from '@/lib/quick-book-schedule';
import { withQuickBookWorkspace } from '@/lib/quick-book-workspace';
import { sendVoodooSms } from '@/lib/voodoo-sms';
import type { AssistantLinkInput, AssistantLinkResult } from './assistant';

/**
 * The virtual assistant's location link: the same quick booking and text the
 * Assisted Chat app makes with "Send link". The caller shares where they are
 * and their tyre size on it, and staff confirm the price as for any link.
 */

const LINK_HOURS = 2;
/** A placeholder the texts and apps know ("Hi there"), for a caller who gave no name. */
const NO_NAME = 'Customer';

type Row = Record<string, unknown>;

async function rows<T = Row>(query: ReturnType<typeof sql>): Promise<T[]> {
  const result = await db.execute(query) as unknown as { rows?: T[] } | T[];
  return Array.isArray(result) ? result : result.rows ?? [];
}

/**
 * The admin the booking is filed under (a quick booking must have one): whoever
 * has Assisted Chat on an iPhone, most recently active first.
 */
async function filingAdmin(): Promise<string | null> {
  const [row] = await rows<{ id: string }>(sql`
    SELECT u.id FROM users u
    LEFT JOIN phone_app_devices d ON d.user_id = u.id AND d.disabled_at IS NULL
    WHERE u.role = 'admin'
    ORDER BY (d.user_id IS NOT NULL) DESC, d.updated_at DESC NULLS LAST, u.id
    LIMIT 1
  `);
  return row ? String(row.id) : null;
}

/** A link this number was sent in the last two hours and has not used: sent again, not made twice. */
async function openLinkFor(national: string, international: string): Promise<{ token: string; name: string } | null> {
  const [row] = await rows<{ location_link_token: string; customer_name: string }>(sql`
    SELECT location_link_token, customer_name FROM quick_bookings
    WHERE regexp_replace(customer_phone, '[^0-9]', '', 'g') IN (${national}, ${international})
      AND status = 'pending_location' AND location_link_token IS NOT NULL
      AND COALESCE(location_link_used, FALSE) = FALSE
      AND location_link_expiry > now() + interval '20 minutes'
      AND created_at > now() - interval '2 hours'
    ORDER BY created_at DESC
    LIMIT 1
  `);
  return row ? { token: row.location_link_token, name: row.customer_name } : null;
}

async function createLinkBooking(input: AssistantLinkInput, national: string): Promise<string | null> {
  const adminId = await filingAdmin();
  if (!adminId) return null;
  const token = randomBytes(32).toString('hex');
  const expiry = new Date(Date.now() + LINK_HOURS * 60 * 60 * 1000).toISOString();
  const breakdown = withQuickBookWorkspace(
    withQuickBookSchedule({}, { bookingType: 'emergency', scheduledAt: null }),
    getProjectSource(TYRE_RESCUE_SOURCE_APP)!,
  );
  await db.execute(sql`
    INSERT INTO quick_bookings (
      admin_id, customer_name, customer_phone, location_method, location_link_token, location_link_expiry,
      service_type, tyre_count, surcharge_percent, price_breakdown, admin_adjustment_amount, status, notes
    ) VALUES (
      ${adminId}::uuid, ${input.name ?? NO_NAME}, ${national}, 'link', ${token}, ${expiry}::timestamptz,
      'fit', 1, '0.00', ${JSON.stringify(breakdown)}::jsonb, '0.00', 'pending_location', ${`Phone call. ${input.notes}`}
    )
  `);
  return token;
}

export async function textLocationLink(input: AssistantLinkInput): Promise<AssistantLinkResult> {
  // input.phone is a UK mobile as E.164 digits (447...).
  const national = `0${input.phone.slice(2)}`;
  const open = await openLinkFor(national, input.phone);
  const token = open?.token ?? await createLinkBooking(input, national);
  if (!token) return { ok: false, reused: false, error: 'No admin to file the booking under' };

  const message = buildLocationSmsMessage({
    customerName: input.name ?? open?.name ?? NO_NAME,
    locationLink: `${getOutboundUrl()}/locate/${token}`,
    serviceType: 'fit',
    expiryHours: LINK_HOURS,
  });
  const sms = await sendVoodooSms({ to: national, message });
  return sms.ok ? { ok: true, reused: Boolean(open) } : { ok: false, reused: Boolean(open), error: sms.error ?? 'SMS failed' };
}
