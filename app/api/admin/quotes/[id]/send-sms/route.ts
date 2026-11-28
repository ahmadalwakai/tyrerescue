import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';
import { adminQuoteDrafts, quickBookings } from '@/lib/db/schema';
import {
  AdminQuoteError,
  authenticateAdminQuoteRequest,
  buildAdminQuoteWhatsAppMessage,
  serializeAdminQuoteWithSchedule,
  validateAdminQuoteScheduleForConfirmation,
  withAdminQuoteScheduleLock,
} from '@/lib/admin-quotes';
import { extractQuickBookTyreLineSelections } from '@/lib/quick-book-pricing';
import { sendVoodooSms } from '@/lib/voodoo-sms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const paramsSchema = z.object({ id: z.string().uuid() });

async function loadQuote(id: string) {
  const [quote] = await db
    .select()
    .from(adminQuoteDrafts)
    .where(eq(adminQuoteDrafts.id, id))
    .limit(1);
  return quote ?? null;
}

async function loadLinkedTyreLines(quickBookingId: string | null) {
  if (!quickBookingId) return [];
  const [quickBooking] = await db
    .select({ priceBreakdown: quickBookings.priceBreakdown })
    .from(quickBookings)
    .where(eq(quickBookings.id, quickBookingId))
    .limit(1);
  return extractQuickBookTyreLineSelections({ priceBreakdown: quickBooking?.priceBreakdown });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateAdminQuoteRequest(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const parsedParams = paramsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid quote id' }, { status: 400 });
  }

  const row = await loadQuote(parsedParams.data.id);
  if (!row) {
    return NextResponse.json({ error: 'Quote not found' }, { status: 404 });
  }

  try {
    return await withAdminQuoteScheduleLock(row.quickBookingId, async () => {
      const current = await loadQuote(row.id);
      if (!current || current.quickBookingId !== row.quickBookingId) throw new AdminQuoteError('Quote changed. Reload before sending.', 409);
      await validateAdminQuoteScheduleForConfirmation(current);
      const quote = await serializeAdminQuoteWithSchedule(current);
      if (quote.isExpired || quote.quoteStatus === 'CANCELLED') throw new AdminQuoteError('Refresh this quote before sending it.', 409);
      if (!quote.smsAvailable) {
        return NextResponse.json(
          { error: quote.smsUnavailableReason ?? 'SMS is not available for this quote', quote },
          { status: 400 },
        );
      }
      if (!quote.customerPhone) {
        return NextResponse.json({ error: 'Customer phone is required', quote }, { status: 400 });
      }

      const tyreLines = await loadLinkedTyreLines(current.quickBookingId);
      const message = buildAdminQuoteWhatsAppMessage({
        quoteRef: current.quoteRef,
        priceAmount: current.priceAmount,
        quantity: current.quantity,
        tyreSize: current.tyreSize,
        tyreLines,
        expiresAt: current.expiresAt,
        bookingType: quote.bookingType,
        scheduledAt: quote.scheduledAt,
      });
      const result = await sendVoodooSms({ to: quote.customerPhone, message });
      if (!result.ok) {
        return NextResponse.json(
          { error: result.error ?? 'SMS send failed', provider: result.provider, quote },
          { status: result.error?.includes('not configured') ? 400 : 502 },
        );
      }

      return NextResponse.json({
        ok: true,
        provider: result.provider,
        providerMessageId: result.providerMessageId ?? null,
        quote,
      });
    });
  } catch (error) {
    if (error instanceof AdminQuoteError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('[admin-quotes:send-sms] failed', error);
    return NextResponse.json({ error: 'Could not send this quote. Check its status before retrying.' }, { status: 503 });
  }
}
