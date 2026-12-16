import { NextResponse } from 'next/server';
import { requirePhoneAdmin } from '@/lib/phone/admin';
import { findCall, markHandled } from '@/lib/phone/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Marks a missed call or voicemail as dealt with. */
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAdmin();
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  const body = (await request.json().catch(() => null)) as { handled?: unknown } | null;
  if (body?.handled !== true) return NextResponse.json({ error: 'Nothing to change.' }, { status: 400 });
  if (!(await findCall(id))) return NextResponse.json({ error: 'Call not found.' }, { status: 404 });
  await markHandled(id, admin.adminName);
  return NextResponse.json({ ok: true });
}
