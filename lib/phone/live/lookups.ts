import 'server-only';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { classifyTyre } from '@/lib/budget-inventory';
import { callerPhoneKey } from '@/lib/calls/daily-callers';
import {
  RESPONSE_TIMES, responseRegionForCity, responseRegionForPostcode, type RegionResponseTime,
} from '@/lib/seo/response-time';
import * as store from '../store';
import type { LiveLookups } from './session';

/**
 * What the live receptionist can check while it talks: the area for a place,
 * whether a tyre size is on the shelf, and where the caller's own bookings are
 * up to. Each answer is a few plain sentences for Claude, never a price. The
 * caller's bookings are found by the number they ring from only.
 */

const SCOTTISH_POSTCODE_AREAS = new Set(['G', 'ML', 'PA', 'EH', 'FK', 'KY', 'KA', 'DG', 'TD', 'DD', 'AB', 'IV', 'PH', 'KW', 'HS', 'ZE']);

/** A road or a junction ("M8", "the A82", "J15"), not a postcode district, when it has no second half. */
const ROAD = /^(?:[AMBJ]\d{1,4})$/i;

/** A UK postcode or district in what was said ("G31 1PD", "g31", "PA34 4AB"), upper case; null if none. Roads are skipped. */
export function postcodeIn(text: string): string | null {
  for (const match of text.trim().matchAll(/\b([A-Z]{1,2}\d[A-Z\d]?)(?:\s*(\d[A-Z]{2}))?\b/gi)) {
    // "A77 1st exit": an ordinal is not the second half of a postcode.
    if (match[2] && !/^\d(?:st|nd|rd|th)$/i.test(match[2])) return `${match[1]} ${match[2]}`.toUpperCase();
    if (!ROAD.test(match[1])) return match[1].toUpperCase();
  }
  return null;
}

/** Said a road or a junction: "on the M8", "A82", "junction 4 of the M74". */
function soundsLikeRoad(text: string): boolean {
  return /\b(?:[AMB]\d{1,4}(?:\(M\))?|J\d{1,2}|junction|motorway|dual carriageway|slip road|hard shoulder)\b/i.test(text);
}

function areaSentence(rt: RegionResponseTime): string {
  const hours = rt.roundTheClock
    ? 'Emergency callouts run round the clock there.'
    : rt.region === 'islands' ? '' : 'Callouts there are days and evenings, with night callouts by arrangement.';
  const reach = rt.region === 'islands'
    ? `Visits are pre-booked, because the tyres travel by ferry, and a fitter usually reaches you ${rt.label} (a usual time, not a promise).`
    : `A fitter usually takes ${rt.label} to get there (a usual time, not a promise).`;
  return `${rt.areaLabel}. ${hours} ${reach}`.replace(/\s+/g, ' ').trim();
}

/** The area for a postcode or a town, as the site describes it. */
export function areaAnswer(place: string): string {
  const postcode = postcodeIn(place);
  if (postcode) {
    const region = responseRegionForPostcode(postcode);
    if (region) return `${postcode} is in ${areaSentence(RESPONSE_TIMES[region])}`;
    const letters = /^[A-Z]+/.exec(postcode)?.[0] ?? '';
    // Only a whole postcode is surely outside: a half could be misheard.
    if (letters && !SCOTTISH_POSTCODE_AREAS.has(letters) && postcode.includes(' ')) {
      return `${postcode} isn't a Scottish postcode, so it's outside the usual area. The team can say whether they can help.`;
    }
  }
  const slug = place.trim().toLowerCase().replace(/[^a-z\s-]/g, ' ').trim().replace(/\s+/g, '-');
  const region = slug ? responseRegionForCity(slug) : undefined;
  if (region) return `${place.trim()} is in ${areaSentence(RESPONSE_TIMES[region])}`;
  if (soundsLikeRoad(place)) {
    return `"${place.trim()}" is a road, not a place that can be checked. Ask which junction or the nearest town, or a postcode if they can see one (a phone map shows it).`;
  }
  return `Not sure exactly where "${place.trim()}" is. Ask for the postcode or the nearest town to check.`;
}

/** Width, profile and rim from a size as said or written ("205/55 R16", "205 55 16"); null if unclear. */
export function tyreSizeParts(text: string): { width: number; aspect: number; rim: number } | null {
  const match = /(\d{3})\s*[/\s-]?\s*(\d{2})\s*(?:z?r|-)?\s*(\d{2})\b/i.exec(text);
  if (!match) return null;
  const [width, aspect, rim] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (width < 125 || width > 355 || aspect < 25 || aspect > 85 || rim < 12 || rim > 24) return null;
  return { width, aspect, rim };
}

export interface StockRow {
  stockNew: number | null;
  season: string | null;
  tier: string | null;
}

/** Whether a size is on the shelf (budget, fitted the same day) or ordered in; never prices. */
export function stockAnswer(size: { width: number; aspect: number; rim: number }, rows: StockRow[]): string {
  const said = `${size.width}/${size.aspect} R${size.rim}`;
  if (rows.length === 0) return `${said}: not a size on our list. The team will check whether they can get it.`;
  const onShelf = rows
    .filter((row) => classifyTyre(said, row.stockNew ?? 0, row.season, row.tier ?? 'mid').isImmediateAvailable)
    .reduce((sum, row) => sum + (row.stockNew ?? 0), 0);
  const toOrder = rows.some((row) => (row.tier ?? 'mid') !== 'budget');
  const later = toOrder ? ' Mid-range or premium can be ordered in for a booked day, usually 2 to 3 working days.' : '';
  if (onShelf > 0) {
    return `${said}: budget tyres on the shelf now (${onShelf} in stock), so it can be fitted today, emergencies included.${later}`;
  }
  return `${said}: none on the shelf right now.${later} The team will confirm what they can get and when.`;
}

export interface BookingRow {
  ref: string;
  status: string;
  createdAt: Date;
  scheduledAt: Date | null;
  quantity: number | null;
  tyreSize: string | null;
}

export interface LinkRow {
  status: string;
  createdAt: Date;
}

const BOOKING_STAGE: Record<string, string> = {
  draft: 'not finished yet',
  pricing_ready: 'priced, not paid yet',
  awaiting_payment: 'waiting for payment on the link',
  payment_failed: "the payment didn't go through",
  paid: 'paid, and a fitter is being arranged',
  deposit_paid: 'deposit paid, and a fitter is being arranged',
  driver_assigned: 'a fitter has been assigned',
  en_route: 'the fitter is on the way to them now',
  arrived: 'the fitter has arrived',
  in_progress: 'the fitter is working on it now',
  completed: 'done',
  cancelled: 'cancelled',
  cancelled_refund_pending: 'cancelled, with a refund being processed',
  refunded: 'cancelled and refunded',
  refunded_partial: 'cancelled and partly refunded',
};

const LINK_STAGE: Record<string, string> = {
  pending_location: "it's waiting for them to open it and share where they are",
  location_received: 'they shared where they are, and the team is checking the price',
  quoted: 'the team has confirmed the price on it, and it is waiting for them to pay',
};

const LONDON = 'Europe/London';

/** "today at 13:12", "yesterday at 09:05" or "Fri 19 Dec at 10:00", in UK time. */
export function whenSaid(at: Date, now: Date): string {
  const day = (date: Date) => date.toLocaleDateString('en-GB', { timeZone: LONDON });
  const time = at.toLocaleTimeString('en-GB', { timeZone: LONDON, hour: '2-digit', minute: '2-digit' });
  if (day(at) === day(now)) return `today at ${time}`;
  if (day(at) === day(new Date(now.getTime() - 86_400_000))) return `yesterday at ${time}`;
  if (day(at) === day(new Date(now.getTime() + 86_400_000))) return `tomorrow at ${time}`;
  const date = at.toLocaleDateString('en-GB', { timeZone: LONDON, weekday: 'short', day: 'numeric', month: 'short' });
  return `${date} at ${time}`;
}

/** Where the caller's own bookings and texted links are up to. */
export function bookingsAnswer(bookings: BookingRow[], links: LinkRow[], now: Date): { text: string; enRoute: boolean } {
  if (bookings.length === 0 && links.length === 0) {
    return {
      text: 'Nothing found for the number they are calling from in the last two months. It may have been booked from another number: the team can check.',
      enRoute: false,
    };
  }
  const lines = bookings.map((booking) => {
    const what = [
      booking.quantity ? `${booking.quantity} tyre${booking.quantity === 1 ? '' : 's'}` : null,
      booking.tyreSize ? `size ${booking.tyreSize}` : null,
    ].filter(Boolean).join(', ');
    const when = booking.scheduledAt ? `, booked for ${whenSaid(booking.scheduledAt, now)}` : '';
    return `Booking ${booking.ref}, made ${whenSaid(booking.createdAt, now)}${what ? ` (${what})` : ''}${when}: ${BOOKING_STAGE[booking.status] ?? booking.status}.`;
  });
  for (const link of links) {
    lines.push(`A booking link was texted ${whenSaid(link.createdAt, now)}: ${LINK_STAGE[link.status] ?? 'still open'}.`);
  }
  return { text: lines.join(' '), enRoute: bookings.some((booking) => booking.status === 'en_route') };
}

type Row = Record<string, unknown>;

async function rows(query: ReturnType<typeof sql>): Promise<Row[]> {
  const result = await db.execute(query);
  return result.rows as Row[];
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === 'string' && value) return new Date(value);
  return null;
}

/** The lookups for one call: its bookings are those made from the caller's number. */
/** Whether a size is on the shelf: a few plain sentences, never a price. */
export async function stockLookup(size: string): Promise<string> {
  const parts = tyreSizeParts(size);
  if (!parts) return "Couldn't read that size. Ask for the three numbers on the side of the tyre, like two oh five, fifty-five, sixteen.";
  const found = await rows(sql`
    SELECT p.stock_new, p.season, c.tier
    FROM tyre_products p
    LEFT JOIN tyre_catalogue c ON c.id = p.catalogue_id
    WHERE p.width = ${parts.width} AND p.aspect = ${parts.aspect} AND p.rim = ${parts.rim} AND p.available_new = true
      AND p.price_new IS NOT NULL
  `);
  return stockAnswer(parts, found.map((row) => ({
    stockNew: row.stock_new === null ? null : Number(row.stock_new),
    season: (row.season as string | null) ?? null,
    tier: (row.tier as string | null) ?? null,
  })));
}

/** Bookings and open links made from one number (its last 10 digits, callerPhoneKey). */
export async function bookingsLookup(key: string): Promise<{ text: string; enRoute: boolean }> {
  const [bookings, links] = await Promise.all([
    rows(sql`
      SELECT ref_number, status, created_at, scheduled_at, quantity, tyre_size_display
      FROM bookings
      WHERE right(regexp_replace(customer_phone, '[^0-9]', '', 'g'), 10) = ${key}
        AND created_at > now() - interval '60 days'
      ORDER BY created_at DESC
      LIMIT 3
    `),
    rows(sql`
      SELECT status, created_at
      FROM quick_bookings
      WHERE right(regexp_replace(customer_phone, '[^0-9]', '', 'g'), 10) = ${key}
        AND booking_id IS NULL
        AND status IN ('pending_location', 'location_received', 'quoted')
        AND created_at > now() - interval '3 days'
      ORDER BY created_at DESC
      LIMIT 2
    `),
  ]);
  return bookingsAnswer(
    bookings.map((row) => ({
      ref: String(row.ref_number),
      status: String(row.status),
      createdAt: asDate(row.created_at) ?? new Date(),
      scheduledAt: asDate(row.scheduled_at),
      quantity: row.quantity === null ? null : Number(row.quantity),
      tyreSize: (row.tyre_size_display as string | null) ?? null,
    })),
    links.map((row) => ({ status: String(row.status), createdAt: asDate(row.created_at) ?? new Date() })),
    new Date(),
  );
}

export function liveLookups(callId: string): LiveLookups {
  return {
    area: async (place) => areaAnswer(place),
    stock: stockLookup,
    bookings: async () => {
      const call = await store.findCall(callId);
      const key = callerPhoneKey(call?.from);
      if (!key) {
        return { text: "The caller's number is withheld, so their bookings can't be looked up on the call. The team can check.", enRoute: false };
      }
      return bookingsLookup(key);
    },
  };
}
