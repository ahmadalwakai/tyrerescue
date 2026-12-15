import { NextResponse } from 'next/server';
import type { SQL } from 'drizzle-orm';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings, bookingTyres, tyreProducts } from '@/lib/db/schema';
import { generateBookingCustomerInvoicePdf } from '@/lib/invoice-pdf';
import { buildBookingCustomerInvoiceFromBooking, InvoiceDomainError } from '@/lib/invoices/invoice-domain';
import { getBookingPaymentSummary } from '@/lib/payments/payment-summary';
import { displayStringsForBookingTyres } from '@/lib/bookings/tyre-line-display';
import { greetingName } from '@/lib/quick-book-message-templates';
import { validateRecipientEmail } from '@/lib/email/validate-recipient';

export interface CustomerInvoiceOptions {
  /** The booking's own link may have been forwarded: its invoice leaves the phone off. */
  showPhone?: boolean;
}

const COMPANY = {
  name: 'Tyre Rescue',
  address: '3, 10 Gateside St, Glasgow G31 1PD',
  phone: '0333 015 2519',
  email: 'support@tyrerescue.uk',
};

/**
 * The customer's invoice PDF for one booking, found by `where` (the caller
 * has already decided who may see it). Shared by the account dashboard and
 * the booking's own signed link.
 */
export async function bookingCustomerInvoiceResponse(
  where: SQL | undefined,
  source: string,
  options: CustomerInvoiceOptions = {},
): Promise<Response> {
  const [booking] = await db
    .select({
      id: bookings.id,
      refNumber: bookings.refNumber,
      customerName: bookings.customerName,
      customerEmail: bookings.customerEmail,
      customerPhone: bookings.customerPhone,
      addressLine: bookings.addressLine,
      subtotal: bookings.subtotal,
      vatAmount: bookings.vatAmount,
      totalAmount: bookings.totalAmount,
      createdAt: bookings.createdAt,
      status: bookings.status,
      serviceType: bookings.serviceType,
      paymentType: bookings.paymentType,
      depositAmountPence: bookings.depositAmountPence,
      remainingBalancePence: bookings.remainingBalancePence,
      depositPaidAt: bookings.depositPaidAt,
      stripePiId: bookings.stripePiId,
      stripeDepositPiId: bookings.stripeDepositPiId,
      userId: bookings.userId,
      vehicleReg: bookings.vehicleReg,
      vehicleMake: bookings.vehicleMake,
      vehicleModel: bookings.vehicleModel,
      tyreSizeDisplay: bookings.tyreSizeDisplay,
      quantity: bookings.quantity,
      priceSnapshot: bookings.priceSnapshot,
    })
    .from(bookings)
    .where(where)
    .limit(1);

  if (!booking) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
  }

  const paymentSummary = await getBookingPaymentSummary({
    id: booking.id,
    refNumber: booking.refNumber,
    status: booking.status,
    paymentType: booking.paymentType,
    totalAmount: booking.totalAmount.toString(),
    subtotal: booking.subtotal.toString(),
    vatAmount: booking.vatAmount.toString(),
    depositAmountPence: booking.depositAmountPence,
    remainingBalancePence: booking.remainingBalancePence,
    depositPaidAt: booking.depositPaidAt,
    stripePiId: booking.stripePiId,
    stripeDepositPiId: booking.stripeDepositPiId,
  });
  const tyreRows = await db
    .select({
      quantity: bookingTyres.quantity,
      unitPrice: bookingTyres.unitPrice,
      service: bookingTyres.service,
      brand: tyreProducts.brand,
      pattern: tyreProducts.pattern,
      sizeDisplay: tyreProducts.sizeDisplay,
      width: tyreProducts.width,
      aspect: tyreProducts.aspect,
      rim: tyreProducts.rim,
    })
    .from(bookingTyres)
    .leftJoin(tyreProducts, eq(bookingTyres.tyreId, tyreProducts.id))
    .where(eq(bookingTyres.bookingId, booking.id));
  const tyreLines = displayStringsForBookingTyres({
    priceSnapshot: booking.priceSnapshot,
    tyreRows,
    tyreSizeDisplay: booking.tyreSizeDisplay,
    quantity: booking.quantity,
  });

  try {
    const invoice = buildBookingCustomerInvoiceFromBooking({
      booking: {
        id: booking.id,
        refNumber: booking.refNumber,
        status: booking.status,
        // A phone or walk-in booking's placeholder name and email are not the customer's.
        customerName: greetingName(booking.customerName) === 'there' ? 'Customer' : booking.customerName,
        customerEmail: validateRecipientEmail(booking.customerEmail).ok ? booking.customerEmail : 'Not provided',
        customerPhone: options.showPhone === false ? null : booking.customerPhone,
        addressLine: booking.addressLine,
        totalAmount: booking.totalAmount.toString(),
        createdAt: booking.createdAt,
        vehicleReg: booking.vehicleReg,
        vehicleMake: booking.vehicleMake,
        vehicleModel: booking.vehicleModel,
        tyreSizeDisplay: booking.tyreSizeDisplay,
        quantity: booking.quantity,
        priceSnapshot: booking.priceSnapshot,
        tyreLines,
        serviceType: booking.serviceType,
        vatAmount: booking.vatAmount.toString(),
      },
      paymentSummary,
      company: COMPANY,
      invoiceNumber: `INV-${booking.refNumber}`,
      source: `${source}:${booking.refNumber}`,
    });
    const pdfBytes = await generateBookingCustomerInvoicePdf(invoice);

    return new Response(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="INV-${booking.refNumber}.pdf"`,
        'Content-Length': String(pdfBytes.length),
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    if (error instanceof InvoiceDomainError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
