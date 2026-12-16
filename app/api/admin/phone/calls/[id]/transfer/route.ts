import { NextResponse } from 'next/server';
import { requirePhoneAdmin } from '@/lib/phone/admin';
import { TransferError, transferToStaff } from '@/lib/phone/flow';
import { productionDeps } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Rings a staff mobile for a call in progress. They hear who is calling and
 * join on 1; the panel stays on until they do, then hangs up.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAdmin();
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  const body = (await request.json().catch(() => null)) as { staffId?: unknown } | null;
  if (typeof body?.staffId !== 'string') return NextResponse.json({ error: 'Choose who to pass the call to.' }, { status: 400 });
  try {
    await transferToStaff(productionDeps(admin.config), id, body.staffId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof TransferError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: 'Vonage did not start the transfer call.' }, { status: 502 });
  }
}
