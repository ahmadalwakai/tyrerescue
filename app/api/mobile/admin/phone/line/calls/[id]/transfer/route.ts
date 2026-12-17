import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { TransferError, transferToStaff } from '@/lib/phone/flow';
import { productionDeps } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** From the app: rings a staff mobile for the call in progress; they join on 1. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  const body = (await request.json().catch(() => null)) as { staffId?: unknown } | null;
  if (typeof body?.staffId !== 'string') return appJson({ error: 'Choose who to pass the call to.' }, 400);
  try {
    await transferToStaff(productionDeps(admin.config), id, body.staffId);
    return appJson({ ok: true });
  } catch (error) {
    if (error instanceof TransferError) return appJson({ error: error.message }, 409);
    return appJson({ error: 'Vonage did not start the transfer call.' }, 502);
  }
}
