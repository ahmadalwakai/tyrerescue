import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { appAnswering } from '@/lib/phone/flow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The iPhone pressed Answer. Joining takes a few seconds; this keeps the
 * customer from going to voicemail meanwhile. 409: the call is no longer
 * ringing (taken on another phone, or the caller went), so stop at once.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  if (!(await appAnswering(id, admin.userId))) return appJson({ error: 'This call is no longer ringing.' }, 409);
  return appJson({ ok: true });
}
