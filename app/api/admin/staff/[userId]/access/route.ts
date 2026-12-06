import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { executeStaffAccessAction, StaffAccessError, staffAccessActionSchema } from '@/lib/auth/staff-access';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const noStore = { 'Cache-Control': 'private, no-store' };

/**
 * POST /api/admin/staff/[userId]/access — suspend or reactivate a driver or
 * admin. Suspension signs them out everywhere and keeps every record.
 * Body: { action: 'suspend', reason } | { action: 'reactivate' }
 */
export async function POST(request: Request, { params }: { params: Promise<{ userId: string }> }) {
  let actorId: string;
  try {
    actorId = (await requireAdmin()).user.id;
  } catch (error) {
    const forbidden = error instanceof Error && error.message.includes('Forbidden');
    return NextResponse.json({ error: forbidden ? 'Admin access required' : 'Unauthorized' },
      { status: forbidden ? 403 : 401, headers: noStore });
  }

  const { userId } = await params;
  if (!UUID.test(userId)) {
    return NextResponse.json({ error: 'Staff member not found.' }, { status: 404, headers: noStore });
  }

  const parsed = staffAccessActionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, { status: 400, headers: noStore });
  }

  try {
    const result = await executeStaffAccessAction(userId, parsed.data, actorId, request);
    return NextResponse.json(result, { headers: noStore });
  } catch (error) {
    if (error instanceof StaffAccessError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    console.error('[staff-access] action failed', error);
    return NextResponse.json({ error: 'Could not update this account. Please try again.' }, { status: 500, headers: noStore });
  }
}
