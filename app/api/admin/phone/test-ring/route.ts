import { NextResponse } from 'next/server';
import { requirePhoneAdmin } from '@/lib/phone/admin';
import { sendTestRing } from '@/lib/phone/flow';
import { productionDeps } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The test page's button: rings this admin's iPhones with nobody on the line. */
export async function POST() {
  const admin = await requirePhoneAdmin();
  if (admin instanceof NextResponse) return admin;
  return NextResponse.json(await sendTestRing(productionDeps(admin.config), admin.userId), { headers: { 'Cache-Control': 'no-store' } });
}
