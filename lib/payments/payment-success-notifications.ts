import { eq } from 'drizzle-orm';
import { buildCustomerBookingTrackingUrl } from '@/lib/customer-booking-access';
import { getOutboundUrl } from '@/lib/config/site';
import { getCustomerTrackingOrigin, getMessageBrand, getSmsSenderId } from '@/lib/config/message-brand';
import { db, bookings, bookingTyres, tyreProducts } from '@/lib/db';
import { sendBookingEmailOnce } from '@/lib/email/resend';
import { bookingConfirmed, paymentReceipt, adminNewBooking } from '@/lib/email/templates';
import { createAdminNotification } from '@/lib/notifications';
import { ensureTrackingSession } from '@/lib/tracking-session';
import { sendAdminExpoPush } from '@/lib/notifications/expo-admin-push';
import { sendAdminOpsPush, sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';
import { notifyDriverPaymentReceived } from '@/lib/notifications/driver-push';
import type { StripePaymentIdentity } from '@/lib/payments/stripe-webhook';
import { formatTyreDisplayLine, resolveBookingTyreDisplay, totalTyreLineQuantity } from '@/lib/bookings/tyre-line-display';
import { commitReservationsForBooking } from '@/lib/inventory/stock-service';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { sendVoodooSms } from '@/lib/voodoo-sms';
import { buildBookingConfirmationSmsMessage } from '@/lib/quick-book-message-templates';

/**
 * Customer and staff notifications for a verified successful Stripe payment.
 * Shared by the Stripe webhook and server-side payment recovery so a payment
 * found by either path produces the same emails and alerts.
 *
 * `isNew` is true only for the worker that first recorded the payment; the
 * one-off alerts (in-app, admin push, driver push) are sent only then. Emails
 * go through sendBookingEmailOnce, so repeating them is safe.
 */
export async function notifySuccessfulPayment(payment: StripePaymentIdentity, isNew: boolean) {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, payment.bookingId)).limit(1);
  if (!booking) return;
  await ensureTrackingSession(booking.id);
  if (payment.purpose === 'full') await sendFullPaymentEmails(booking);
  if (!isNew) return;
  const deposit = payment.purpose === 'deposit';
  await createAdminNotification({
    type: 'payment.received',
    title: deposit ? 'Deposit Received' : 'Payment Received',
    body: `£${(payment.amountPence / 100).toFixed(2)} from ${booking.customerEmail} — ${booking.refNumber}`,
    entityType: 'payment', entityId: payment.paymentIntentId!,
    link: `/admin/bookings/${booking.refNumber}`, severity: 'success',
    metadata: { stripeId: payment.paymentIntentId, amount: payment.amountPence, currency: payment.currency },
  });
  await sendAdminExpoPush({
    title: deposit ? 'Deposit received' : 'Payment received',
    body: `${booking.customerName} — £${(payment.amountPence / 100).toFixed(2)} · ${booking.refNumber}`,
    data: { refNumber: booking.refNumber, screen: 'bookings' },
  });
  if (booking.driverId) await notifyDriverPaymentReceived(booking.driverId, booking.refNumber, payment.amountPence, booking.id);
  if (!deposit) await notifyCustomerOfPayment(booking);
}

/**
 * Customer app push and confirmation SMS, matching what the browser confirm
 * route sends when it records the payment first. Only the first recorder
 * (isNew) calls this, so a customer gets one SMS whichever path wins.
 */
async function notifyCustomerOfPayment(booking: typeof bookings.$inferSelect) {
  try {
    await notifyCustomerBookingStatus({ bookingId: booking.id, status: 'paid' });
  } catch (err) {
    console.error('[payment] customer push failed', { bookingId: booking.id, errorType: err instanceof Error ? err.name : 'UnknownError' });
  }
  if (!booking.customerPhone) return;
  try {
    await sendVoodooSms({
      to: booking.customerPhone,
      message: buildBookingConfirmationSmsMessage({
        customerName: booking.customerName,
        refNumber: booking.refNumber,
        trackingUrl: await buildCustomerBookingTrackingUrl(getCustomerTrackingOrigin(booking.sourceApp), booking),
        brandName: getMessageBrand(booking.sourceApp).name,
      }),
      senderId: getSmsSenderId(booking.sourceApp),
    });
  } catch (err) {
    console.error('[payment] confirmation SMS failed', { bookingId: booking.id, errorType: err instanceof Error ? err.name : 'UnknownError' });
  }
}

async function sendFullPaymentEmails(booking: typeof bookings.$inferSelect) {
  const bookingId = booking.id;
  const refNumber = booking.refNumber;
  // Load booking tyres for downstream email rendering.
  const tyresInBooking = await db
    .select()
    .from(bookingTyres)
    .where(eq(bookingTyres.bookingId, bookingId));

  const tyreDisplay = await buildBookingTyreEmailDisplay(booking, tyresInBooking);

  // Parse price snapshot
  const priceSnapshot = booking.priceSnapshot as {
    subtotal: number;
    vatAmount: number;
    total: number;
  };
  const customerSiteUrl = getCustomerTrackingOrigin(booking.sourceApp);
  const adminSiteUrl = getOutboundUrl();
  const trackingUrl = await buildCustomerBookingTrackingUrl(customerSiteUrl, booking);

  // Send booking confirmation email to customer
  try {
    const confirmedEmail = bookingConfirmed({
      customerName: booking.customerName,
      refNumber: booking.refNumber,
      bookingType: booking.bookingType as 'emergency' | 'scheduled',
      serviceType: booking.serviceType,
      scheduledAt: booking.scheduledAt || undefined,
      address: booking.addressLine,
      tyreSummary: tyreDisplay.tyreSummary,
      quantity: tyreDisplay.totalQuantity,
      tyreLines: tyreDisplay.tyreDisplayLines,
      totalTyreQuantity: tyreDisplay.totalQuantity,
      trackingUrl,
      sourceApp: booking.sourceApp,
    });

    await sendBookingEmailOnce({
      to: booking.customerEmail,
      subject: confirmedEmail.subject,
      html: confirmedEmail.html,
      sender: confirmedEmail.sender,
      type: 'booking-confirmed',
      userId: booking.userId,
      bookingId,
    });

    console.log(`Booking confirmation email dispatch attempted for ${refNumber}`);
  } catch (emailError) {
    console.error('Failed to send booking confirmation email:', emailError);
  }

  // Send payment receipt email to customer
  try {
    const receiptEmail = paymentReceipt({
      customerName: booking.customerName,
      refNumber: booking.refNumber,
      invoiceDate: new Date(),
      lineItems: [{
        description: tyreDisplay.receiptDescription,
        quantity: 1,
        unitPrice: priceSnapshot.subtotal,
        total: priceSnapshot.subtotal,
      }],
      subtotal: priceSnapshot.subtotal,
      vatAmount: priceSnapshot.vatAmount,
      total: priceSnapshot.total,
      vatRegistered: false,
      vatNumber: '',
      sourceApp: booking.sourceApp,
    });

    await sendBookingEmailOnce({
      to: booking.customerEmail,
      subject: receiptEmail.subject,
      html: receiptEmail.html,
      sender: receiptEmail.sender,
      type: 'payment-receipt',
      userId: booking.userId,
      bookingId,
    });

    console.log(`Payment receipt email dispatch attempted for ${refNumber}`);
  } catch (emailError) {
    console.error('Failed to send payment receipt email:', emailError);
  }

  // Send admin notification email
  const adminEmail = process.env.ADMIN_EMAIL;
  if (adminEmail) {
    try {
      const adminNotification = adminNewBooking(
        {
          refNumber: booking.refNumber,
          bookingType: booking.bookingType as 'emergency' | 'scheduled',
          serviceType: booking.serviceType,
          customerName: booking.customerName,
          customerPhone: booking.customerPhone,
          customerEmail: booking.customerEmail,
          address: booking.addressLine,
          lat: parseFloat(booking.lat),
          lng: parseFloat(booking.lng),
          tyreSizeDisplay: tyreDisplay.tyreSizeDisplay,
          quantity: tyreDisplay.totalQuantity,
          tyreLines: tyreDisplay.tyreDisplayLines,
          totalTyreQuantity: tyreDisplay.totalQuantity,
          total: priceSnapshot.total,
          scheduledAt: booking.scheduledAt || undefined,
        },
      `${adminSiteUrl}/admin/bookings/${booking.id}`
    );

      await sendBookingEmailOnce({
        to: adminEmail,
        subject: adminNotification.subject,
        html: adminNotification.html,
        type: 'admin-new-booking',
        bookingId,
      });

      console.log(`Admin notification dispatch attempted for ${refNumber}`);
    } catch (adminEmailError) {
      console.error('Failed to send admin notification:', adminEmailError);
    }
  }


}

interface BookingTyreEmailDisplay {
  tyreSummary: string;
  tyreSizeDisplay: string;
  tyreDisplayLines: string[];
  totalQuantity: number;
  receiptDescription: string;
}

async function buildBookingTyreEmailDisplay(
  booking: typeof bookings.$inferSelect,
  tyresInBooking: (typeof bookingTyres.$inferSelect)[],
): Promise<BookingTyreEmailDisplay> {
  const tyreIds = tyresInBooking
    .map((row) => row.tyreId)
    .filter((tyreId): tyreId is string => Boolean(tyreId));
  const productById = new Map<string, typeof tyreProducts.$inferSelect>();

  for (const tyreId of tyreIds) {
    const [tyre] = await db
      .select()
      .from(tyreProducts)
      .where(eq(tyreProducts.id, tyreId))
      .limit(1);
    if (tyre) productById.set(tyreId, tyre);
  }

  const tyreRows = tyresInBooking.map((row) => {
    const tyre = row.tyreId ? productById.get(row.tyreId) : null;
    return {
      quantity: row.quantity,
      unitPrice: row.unitPrice,
      service: row.service,
      brand: tyre?.brand ?? null,
      pattern: tyre?.pattern ?? null,
      sizeDisplay: tyre?.sizeDisplay ?? null,
      width: tyre?.width ?? null,
      aspect: tyre?.aspect ?? null,
      rim: tyre?.rim ?? null,
    };
  });

  const resolved = resolveBookingTyreDisplay({
    priceSnapshot: booking.priceSnapshot,
    tyreRows,
    tyreSizeDisplay: booking.tyreSizeDisplay,
    quantity: booking.quantity,
  });
  const tyreDisplayLines = resolved.lines.map(formatTyreDisplayLine);
  const totalQuantity = totalTyreLineQuantity(resolved.lines) || booking.quantity;
  const receiptDescription = tyreDisplayLines.length > 0 ? tyreDisplayLines.join('; ') : 'Tyre service';

  return {
    tyreSummary: tyreDisplayLines.length > 0 ? tyreDisplayLines.join(', ') : 'Tyre service',
    tyreSizeDisplay: resolved.lines[0]?.size ?? booking.tyreSizeDisplay ?? 'N/A',
    tyreDisplayLines,
    totalQuantity,
    receiptDescription,
  };
}

const PAYMENT_REVIEW_REASONS: Record<string, string> = {
  payment_received_for_cancelled_booking: 'the booking is cancelled or refunded',
  deposit_already_settled: 'its deposit was already paid',
  payment_exceeds_outstanding_balance: 'it is more than the balance that was due',
};

/**
 * A card payment was taken but could not be applied to its booking (it was
 * cancelled, or the amount is more than was owed). The money is real and a
 * refund or a decision is owed, so staff are told at once; previously this
 * was only a ledger row nobody was alerted to.
 *
 * Redeliveries of an already reported payment carry a different reason and
 * are not announced again.
 */
export async function alertPaymentNeedsReview(params: {
  bookingId: string;
  refNumber?: string | null;
  amountPence: number;
  reason?: string;
}): Promise<void> {
  const why = params.reason ? PAYMENT_REVIEW_REASONS[params.reason] : undefined;
  if (!why) return;
  const ref = params.refNumber ?? params.bookingId;
  const title = 'Payment needs a decision';
  const body = `£${(params.amountPence / 100).toFixed(2)} was paid for ${ref}, but ${why}. Refund it or reopen the booking.`;
  // The staff iPhones: the admin inbox alone reaches nobody.
  try {
    await sendAdminOpsPush({ kind: 'payment_needs_review', title, body, data: { refNumber: params.refNumber ?? '' } });
  } catch {
    // Best effort, as the inbox entry below.
  }
  try {
    await createAdminNotification({
      type: 'payment.received',
      title,
      body,
      entityType: 'booking',
      entityId: params.bookingId,
      link: params.refNumber ? `/admin/bookings/${params.refNumber}` : undefined,
      severity: 'critical',
      metadata: { refNumber: params.refNumber ?? undefined, important: true, paymentReviewReason: params.reason },
    });
  } catch {
    // Never let the alert fail the webhook: the ledger row is already saved.
  }
}

/**
 * Deduct stock for a booking whose payment is already saved as paid.
 *
 * A transient database failure is returned as `retry: true` so a webhook can
 * ask Stripe to redeliver (the commit is idempotent). A stock shortfall or a
 * missing product will not fix itself on retry: the customer has paid, so
 * staff are alerted to source the tyre instead of the event failing forever.
 */
export async function settleStockAfterPayment(params: {
  bookingId: string;
  refNumber?: string | null;
  actor: 'system' | 'webhook' | 'cron';
  note: string;
}): Promise<{ ok: boolean; retry: boolean }> {
  const result = await commitReservationsForBooking({
    bookingId: params.bookingId,
    actor: params.actor,
    note: params.note,
  });
  if (result.success) return { ok: true, retry: false };
  if (result.code === 'DB_ERROR') return { ok: false, retry: true };

  console.error('[payment] paid booking needs stock review', {
    bookingId: params.bookingId,
    code: result.code,
  });
  const ref = params.refNumber ?? params.bookingId;
  const message = {
    title: 'Paid booking needs stock check',
    body: `${ref} is paid but its tyres could not be taken from stock (${result.code}). Source the tyre before the job.`,
  };
  // The inbox below is rarely opened: the staff iPhones are what gets read.
  sendAdminOpsPushInBackground({ kind: 'booking_stock_alert', ...message, data: { refNumber: ref } });
  try {
    await createAdminNotification({
      type: 'stock.low',
      ...message,
      entityType: 'booking',
      entityId: params.bookingId,
      link: params.refNumber ? `/admin/bookings/${params.refNumber}` : undefined,
      severity: 'critical',
      metadata: { refNumber: params.refNumber ?? undefined, important: true, stockCommitCode: result.code },
    });
  } catch {
    // The shortfall is already logged above; never let the alert fail the payment.
  }
  return { ok: false, retry: false };
}
