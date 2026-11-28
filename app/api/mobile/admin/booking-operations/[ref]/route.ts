import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { BookingOperationError, getBookingOperations, updateBookingOperations } from '@/lib/admin/booking-ownership';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ ref: string }> };

function failure(error: unknown) {
  if (error instanceof BookingOperationError) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error('[booking-operations] request failed');
  return NextResponse.json({ error: 'Could not update booking responsibility. Please retry.' }, { status: 500 });
}

export async function GET(request: Request, context: Context) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try { return NextResponse.json(await getBookingOperations((await context.params).ref, user.id)); }
  catch (error) { return failure(error); }
}

export async function POST(request: Request, context: Context) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'Invalid action.' }, { status: 400 });
  try { return NextResponse.json(await updateBookingOperations((await context.params).ref, user.id, body as Record<string, unknown>)); }
  catch (error) { return failure(error); }
}
