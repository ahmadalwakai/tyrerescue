import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { bookings } from '@/lib/db/schema';
import { eq, and } from 'drizzle-orm';
import { bookingCustomerInvoiceResponse } from '@/lib/invoices/booking-customer-invoice-response';

export async function GET(
  _request: Request,
  props: { params: Promise<{ ref: string }> }
) {
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { ref } = await props.params;

  return bookingCustomerInvoiceResponse(and(eq(bookings.refNumber, ref), eq(bookings.userId, session.user.id)), 'dashboard');
}
