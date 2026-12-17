import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { sendTestRing } from '@/lib/phone/flow';
import { productionDeps } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Rings this admin's iPhones with a test call: nobody is on the line. */
export async function POST(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const result = await sendTestRing(productionDeps(admin.config), admin.userId);
  return appJson(result);
}
