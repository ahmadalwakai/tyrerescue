import { and, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';
import { bookingConversations, bookingMessages, bookingStatusHistory, bookingTyres, bookings,
  customerServiceFeedback, messageAttachments, tyreProducts } from '@/lib/db/schema';
import { formatTyreDisplayLine, resolveBookingTyreDisplay } from '@/lib/bookings/tyre-line-display';
import { getBookingPaymentSummary, isPaymentFullySettledForInvoice } from '@/lib/payments/payment-summary';
import { signCustomerInvoiceToken } from '@/app/api/mobile/customer/_lib';

export const customerServiceFeedbackSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional().default(''),
}).strict();

export interface CustomerServiceFeedback {
  rating: number;
  comment: string;
  updatedAt: string;
}

export interface CustomerServiceReport {
  bookingId: string;
  refNumber: string;
  status: 'completed';
  serviceType: string;
  completedAt: string | null;
  vehicle: { registration: string | null; make: string | null; model: string | null };
  tyres: { description: string; quantity: number }[];
  photos: { id: string; url: string }[];
  invoiceDownloadToken: string | null;
  feedback: CustomerServiceFeedback | null;
}

export async function findServiceReportBooking(ref: string) {
  const [booking] = await db.select().from(bookings).where(eq(bookings.refNumber, ref)).limit(1);
  return booking ?? null;
}

function safePhotoUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

/** Call only after authorizing this exact booking. No notes or raw snapshots leave here. */
export async function buildCustomerServiceReport(booking: typeof bookings.$inferSelect): Promise<CustomerServiceReport> {
  if (booking.status !== 'completed') throw new Error('The service is not complete.');
  const [tyreRows, feedbackRows, completedRows, paymentSummary] = await Promise.all([
    db.select({ brand: tyreProducts.brand, pattern: tyreProducts.pattern, sizeDisplay: tyreProducts.sizeDisplay,
      quantity: bookingTyres.quantity, service: bookingTyres.service })
      .from(bookingTyres).leftJoin(tyreProducts, eq(tyreProducts.id, bookingTyres.tyreId))
      .where(eq(bookingTyres.bookingId, booking.id)),
    db.select({ rating: customerServiceFeedback.rating, comment: customerServiceFeedback.comment,
      updatedAt: customerServiceFeedback.updatedAt }).from(customerServiceFeedback)
      .where(eq(customerServiceFeedback.bookingId, booking.id)).limit(1),
    db.select({ at: bookingStatusHistory.createdAt }).from(bookingStatusHistory)
      .where(and(eq(bookingStatusHistory.bookingId, booking.id), eq(bookingStatusHistory.toStatus, 'completed')))
      .orderBy(desc(bookingStatusHistory.createdAt)).limit(1),
    getBookingPaymentSummary(booking),
  ]);
  const completedAt = booking.completedAt ?? completedRows[0]?.at ?? null;
  // Existing driver chat is the explicit customer-sharing boundary. Pre-service
  // tyre uploads and staff-to-driver messages are not completion photographs.
  const serviceStartedAt = booking.inProgressAt ?? completedAt;
  const photoRows = serviceStartedAt ? await db.select({ id: messageAttachments.id, url: messageAttachments.url })
    .from(messageAttachments).innerJoin(bookingMessages, eq(bookingMessages.id, messageAttachments.messageId))
    .innerJoin(bookingConversations, eq(bookingConversations.id, bookingMessages.conversationId))
    .where(and(eq(bookingConversations.bookingId, booking.id), eq(bookingConversations.channel, 'customer_driver'),
      eq(bookingMessages.senderRole, 'driver'), ne(bookingMessages.messageType, 'admin_note'),
      gte(bookingMessages.createdAt, serviceStartedAt), isNull(messageAttachments.deletedAt),
      inArray(messageAttachments.mimeType, ['image/jpeg', 'image/png', 'image/webp'])))
    .orderBy(desc(bookingMessages.createdAt), desc(messageAttachments.id)).limit(12) : [];
  const tyreDisplay = resolveBookingTyreDisplay({ priceSnapshot: booking.priceSnapshot, tyreRows,
    tyreSizeDisplay: booking.tyreSizeDisplay, quantity: booking.quantity });
  const feedback = feedbackRows[0];
  return {
    bookingId: booking.id,
    refNumber: booking.refNumber,
    status: 'completed',
    serviceType: booking.serviceType,
    completedAt: completedAt?.toISOString() ?? null,
    vehicle: { registration: booking.vehicleReg, make: booking.vehicleMake, model: booking.vehicleModel },
    // These are the recorded tyre details, not a new assertion of physical fitment.
    tyres: tyreDisplay.lines.map(line => ({ description: formatTyreDisplayLine(line), quantity: line.quantity })),
    photos: photoRows.filter(photo => safePhotoUrl(photo.url)).reverse(),
    invoiceDownloadToken: isPaymentFullySettledForInvoice(paymentSummary, booking.status)
      ? await signCustomerInvoiceToken({ bookingId: booking.id, refNumber: booking.refNumber, email: booking.customerEmail }) : null,
    feedback: feedback ? { rating: feedback.rating, comment: feedback.comment, updatedAt: feedback.updatedAt.toISOString() } : null,
  };
}

/** One private response per booking; replaying the same submission cannot add duplicates. */
export async function saveCustomerServiceFeedback(bookingId: string, input: z.infer<typeof customerServiceFeedbackSchema>) {
  const result = await db.execute<{ rating: number; comment: string; updatedAt: string }>(sql`
    INSERT INTO customer_service_feedback (booking_id, rating, comment)
    SELECT id, ${input.rating}, ${input.comment} FROM bookings
    WHERE id = ${bookingId}::uuid AND status = 'completed'
    ON CONFLICT (booking_id) DO UPDATE SET
      rating = EXCLUDED.rating, comment = EXCLUDED.comment,
      updated_at = CASE WHEN customer_service_feedback.rating = EXCLUDED.rating
        AND customer_service_feedback.comment = EXCLUDED.comment
        THEN customer_service_feedback.updated_at ELSE NOW() END
    WHERE EXISTS (SELECT 1 FROM bookings WHERE id = ${bookingId}::uuid AND status = 'completed')
    RETURNING rating, comment, updated_at AS "updatedAt"
  `);
  const saved = result.rows[0];
  return saved ? { rating: saved.rating, comment: saved.comment, updatedAt: new Date(saved.updatedAt).toISOString() } : null;
}
