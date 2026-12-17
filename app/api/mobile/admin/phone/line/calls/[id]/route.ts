import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { findCall } from '@/lib/phone/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * One call's state. The iPhone asks while it rings, so it can stop ringing the
 * moment someone else answers or the caller gives up.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  const call = await findCall(id);
  if (!call) return appJson({ error: 'No such call.' }, 404);
  return appJson({
    id: call.id,
    status: call.status,
    ended: call.ended,
    answeredBy: call.answeredBy,
    ringing: call.status === 'ringing' && !call.ended,
  });
}
