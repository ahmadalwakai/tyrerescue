import 'server-only';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { getOutboundUrl } from '@/lib/config/site';
import { getProjectSource, TYRE_RESCUE_SOURCE_APP } from '@/lib/integrations/project-sources';
import { buildLocationSmsMessage } from '@/lib/quick-book-message-templates';
import { withQuickBookSchedule } from '@/lib/quick-book-schedule';
import { withQuickBookWorkspace } from '@/lib/quick-book-workspace';
import { parseTyreSizeInput } from '@/lib/tyre-size-input';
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

/**
 * What the receptionist heard for the booking: the size in the catalogue's form
 * ("205/55/R16", so the link asks the caller only to check it) and how many
 * tyres (the price is for that many). Anything unclear is left for the link.
 */
function bookingDetails(input: AssistantLinkInput): { tyreSize: string | null; tyreCount: number | null } {
  const parsed = parseTyreSizeInput(input.tyreSize ?? null);
  const count = input.tyreCount;
  return {
    tyreSize: parsed.ok && parsed.size.length <= 20 ? parsed.size : null,
    tyreCount: typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= 6 ? count : null,
  };
}

async function rows<T = Row>(query: ReturnType<typeof sql>): Promise<T[]> {
  const result = await db.execute(query) as unknown as { rows?: T[] } | T[];
  return Array.isArray(result) ? result : result.rows ?? [];
}

/**
 * The admin the booking is filed under (a quick booking must have one): a
 * verified admin, whoever has Assisted Chat on an iPhone (signed in) first,
 * most recently active first.
 */
async function filingAdmin(): Promise<string | null> {
  const [row] = await rows<{ id: string }>(sql`
    SELECT u.id FROM users u
    LEFT JOIN phone_app_devices d ON d.user_id = u.id AND d.disabled_at IS NULL
      AND (d.device_session_id IS NULL OR EXISTS (
        SELECT 1 FROM admin_device_sessions s
        WHERE s.id = d.device_session_id AND s.user_id = d.user_id AND s.revoked_at IS NULL
      ))
    WHERE u.role = 'admin' AND u.email_verified = TRUE AND u.staff_suspended_at IS NULL
    ORDER BY (d.user_id IS NOT NULL) DESC, d.updated_at DESC NULLS LAST, u.id
    LIMIT 1
  `);
  return row ? String(row.id) : null;
}

/** What the assistant and the AI receptionist write first in their bookings' notes: only those are ever sent again. */
const NOTES_STARTS = ['Phone call. Virtual assistant:', 'Phone call. AI receptionist:', 'WhatsApp. AI receptionist:'] as const;

/**
 * A link the assistant texted this number in the last two hours that has not
 * been used: sent again (good for another two hours) rather than made twice.
 * A link staff made (another brand, a repair, a scheduled job) is never reused.
 */
async function reuseOpenLink(
  national: string, international: string, name: string | null, expiry: string,
  details: { tyreSize: string | null; tyreCount: number | null },
): Promise<{ token: string; name: string } | null> {
  const [row] = await rows<{ location_link_token: string; customer_name: string }>(sql`
    UPDATE quick_bookings SET
      location_link_expiry = ${expiry}::timestamptz,
      ${name ? sql`customer_name = CASE WHEN customer_name = ${NO_NAME} THEN ${name} ELSE customer_name END,` : sql``}
      ${details.tyreSize ? sql`tyre_size = ${details.tyreSize},` : sql``}
      ${details.tyreCount ? sql`tyre_count = ${details.tyreCount},` : sql``}
      updated_at = now()
    WHERE id = (
      SELECT id FROM quick_bookings
      WHERE regexp_replace(customer_phone, '[^0-9]', '', 'g') IN (${national}, ${international})
        AND (notes LIKE ${`${NOTES_STARTS[0]}%`} OR notes LIKE ${`${NOTES_STARTS[1]}%`} OR notes LIKE ${`${NOTES_STARTS[2]}%`})
        AND service_type = 'fit'
        AND status = 'pending_location' AND location_link_token IS NOT NULL
        AND COALESCE(location_link_used, FALSE) = FALSE
        AND location_link_expiry > now()
        AND created_at > now() - interval '2 hours'
      ORDER BY created_at DESC
      LIMIT 1
    )
    RETURNING location_link_token, customer_name
  `);
  return row ? { token: row.location_link_token, name: row.customer_name } : null;
}

async function createLinkBooking(
  input: Pick<AssistantLinkInput, 'name' | 'notes'> & { channel?: 'phone' | 'whatsapp' }, national: string, expiry: string,
  details: { tyreSize: string | null; tyreCount: number | null },
): Promise<string | null> {
  const adminId = await filingAdmin();
  if (!adminId) return null;
  const token = randomBytes(32).toString('hex');
  const breakdown = withQuickBookWorkspace(
    withQuickBookSchedule({}, { bookingType: 'emergency', scheduledAt: null }),
    getProjectSource(TYRE_RESCUE_SOURCE_APP)!,
  );
  await db.execute(sql`
    INSERT INTO quick_bookings (
      admin_id, customer_name, customer_phone, location_method, location_link_token, location_link_expiry,
      service_type, tyre_size, tyre_count, surcharge_percent, price_breakdown, admin_adjustment_amount, status, notes
    ) VALUES (
      ${adminId}::uuid, ${input.name ?? NO_NAME}, ${national}, 'link', ${token}, ${expiry}::timestamptz,
      'fit', ${details.tyreSize}, ${details.tyreCount ?? 1}, '0.00', ${JSON.stringify(breakdown)}::jsonb, '0.00', 'pending_location',
      ${`${input.channel === 'whatsapp' ? 'WhatsApp.' : 'Phone call.'} ${input.notes}`}
    )
  `);
  return token;
}

/**
 * The same link for a WhatsApp chat (the AI receptionist sends it there, so no
 * text message): any number WhatsApp has, UK or not. The booking keeps a UK
 * mobile in its usual 07 form and any other number as +country.
 */
export async function prepareWhatsAppLink(input: {
  contact: string; name: string | null; notes: string; tyreSize?: string | null; tyreCount?: number | null;
}): Promise<{ ok: true; message: string; reused: boolean } | { ok: false; error: string }> {
  const contact = input.contact.replace(/\D/g, '');
  if (contact.length < 8 || contact.length > 15) return { ok: false, error: 'Not a phone number' };
  const national = /^447\d{9}$/.test(contact) ? `0${contact.slice(2)}` : `+${contact}`;
  const expiry = new Date(Date.now() + LINK_HOURS * 60 * 60 * 1000).toISOString();
  const details = bookingDetails({ ...input, callId: '', phone: contact });
  const open = await reuseOpenLink(national, contact, input.name, expiry, details);
  const token = open?.token ?? await createLinkBooking({ name: input.name, notes: input.notes, channel: 'whatsapp' }, national, expiry, details);
  if (!token) return { ok: false, error: 'No admin to file the booking under' };
  return {
    ok: true,
    reused: Boolean(open),
    message: buildLocationSmsMessage({
      customerName: open?.name ?? input.name ?? NO_NAME,
      locationLink: `${getOutboundUrl()}/locate/${token}`,
      serviceType: 'fit',
      expiryHours: LINK_HOURS,
    }),
  };
}

export async function textLocationLink(input: AssistantLinkInput): Promise<AssistantLinkResult> {
  // input.phone is a UK mobile as E.164 digits (447...).
  const national = `0${input.phone.slice(2)}`;
  const expiry = new Date(Date.now() + LINK_HOURS * 60 * 60 * 1000).toISOString();
  const details = bookingDetails(input);
  const open = await reuseOpenLink(national, input.phone, input.name, expiry, details);
  const token = open?.token ?? await createLinkBooking(input, national, expiry, details);
  if (!token) return { ok: false, reused: false, error: 'No admin to file the booking under' };

  const message = buildLocationSmsMessage({
    customerName: open?.name ?? input.name ?? NO_NAME,
    locationLink: `${getOutboundUrl()}/locate/${token}`,
    serviceType: 'fit',
    expiryHours: LINK_HOURS,
  });
  const sms = await sendVoodooSms({ to: national, message });
  return sms.ok ? { ok: true, reused: Boolean(open) } : { ok: false, reused: Boolean(open), error: sms.error ?? 'SMS failed' };
}
