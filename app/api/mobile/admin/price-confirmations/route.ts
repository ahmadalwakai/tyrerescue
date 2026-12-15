import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { listPendingPriceConfirmations } from '@/lib/location-share/price-confirmation-store';

/**
 * GET /api/mobile/admin/price-confirmations — customers' prices waiting for
 * staff to confirm them before the location link shows them, oldest first.
 * Assisted Chat shows each as a pop-up (lib/location-share/price-confirmation.ts).
 */
export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const items = await listPendingPriceConfirmations(new Date());
    return NextResponse.json({ items }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[price-confirmations] list failed', error);
    return NextResponse.json({ error: 'Could not load prices to confirm.' }, { status: 503 });
  }
}
