import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { buildOfflineConversionsCsv, type OfflineConversionRow } from '@/lib/google-ads/offline-conversions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/ads/offline-conversions
 *
 * CSV of paid website bookings that came from a Google Ads click, for a
 * Google Ads scheduled "conversions from clicks" import over HTTPS. It
 * recovers conversions the browser tag missed (tab closed after paying,
 * late payment confirmation).
 *
 * Only bookings whose visitor granted ad_user_data consent are listed.
 * Protected by HTTP basic auth (the username/password Google Ads stores for
 * the scheduled upload). Responds 503 until it is configured.
 */
export async function GET(request: Request) {
  const username = process.env.ADS_OFFLINE_CONVERSIONS_USER?.trim();
  const password = process.env.ADS_OFFLINE_CONVERSIONS_PASSWORD?.trim();
  const conversionName = process.env.ADS_OFFLINE_CONVERSION_NAME?.trim();
  if (!username || !password || password.length < 16 || !conversionName) {
    return NextResponse.json({ error: 'Offline conversion feed is not configured' }, { status: 503 });
  }
  if (!hasBasicAuth(request, username, password)) {
    return new NextResponse('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="offline-conversions"' },
    });
  }

  const result = await db.execute(sql`
    SELECT b.ref_number, b.gclid, p.paid_at, p.amount
      FROM bookings b
      JOIN LATERAL (
        SELECT MIN(created_at) AS paid_at, SUM(amount::numeric) AS amount
          FROM payments
         WHERE booking_id = b.id AND status = 'succeeded'
      ) p ON p.paid_at IS NOT NULL
     WHERE b.gclid IS NOT NULL
       AND b.ad_user_data_consent = 'granted'
       AND b.source_app = 'tyre_rescue'
       AND b.status IN ('paid', 'deposit_paid', 'driver_assigned', 'en_route', 'arrived', 'in_progress', 'completed')
       AND p.paid_at > NOW() - INTERVAL '90 days'
     ORDER BY p.paid_at ASC
  `);

  const rawRows = ((result as { rows?: unknown[] }).rows ?? result) as Array<Record<string, unknown>>;
  const rows = rawRows.map((row): OfflineConversionRow => ({
    refNumber: String(row.ref_number),
    gclid: String(row.gclid),
    paidAt: new Date(row.paid_at as string | Date),
    amount: Number(row.amount),
  }));

  return new NextResponse(buildOfflineConversionsCsv(rows, conversionName), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}

function hasBasicAuth(request: Request, username: string, password: string): boolean {
  const expected = Buffer.from(`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
  const provided = Buffer.from(request.headers.get('authorization') ?? '');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
