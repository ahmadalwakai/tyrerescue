import { Suspense } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { auth } from '@/lib/auth';
import {
  customerBookingAccessCookieName,
  signCustomerBookingAccessToken,
  verifyCustomerBookingAccessToken,
} from '@/lib/customer-booking-access';
import { greetingName } from '@/lib/quick-book-message-templates';
import { validateRecipientEmail } from '@/lib/email/validate-recipient';
import { db } from '@/lib/db';
import { bookings, bookingTyres, payments, tyreProducts } from '@/lib/db/schema';
import { and, desc, eq } from 'drizzle-orm';
import { SuccessContent } from './SuccessContent';
import { getBrandBySourceApp } from '@/lib/config/site';
import { buildBookingConversionPayload } from '@/lib/analytics/booking-conversion';
import { getBookingPaymentSummary, isPaymentFullySettledForInvoice } from '@/lib/payments/payment-summary';
import { customerLocationLabel, serviceTypeLabel, summaryPriceLines } from '@/lib/booking/success-summary';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ ref: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.trim() || null;
}

/**
 * A booking reference is short and guessable, so it is not a credential.
 * The page shows customer details only to the device that made the booking
 * (its access cookie), a signed access link, the owning account or staff, or
 * the browser Stripe just redirected back with this booking's payment secret.
 */
type BookingViewAccess =
  /** A valid access link or cookie: the page may pass that same token on. */
  | { kind: 'token'; token: string }
  | { kind: 'owner' }
  | { kind: 'payment_redirect' }
  | { kind: 'staff' };

async function canViewBooking(
  booking: { id: string; refNumber: string; userId: string | null; stripePiId: string | null },
  query: Record<string, string | string[] | undefined>,
): Promise<BookingViewAccess | null> {
  const cookieStore = await cookies();
  const token = firstParam(query.accessToken)
    ?? cookieStore.get(customerBookingAccessCookieName(booking.refNumber))?.value
    ?? null;
  if (token && await verifyCustomerBookingAccessToken(token, booking).catch(() => false)) return { kind: 'token', token };

  const clientSecret = firstParam(query.payment_intent_client_secret);
  if (booking.stripePiId && clientSecret?.startsWith(`${booking.stripePiId}_secret_`)) return { kind: 'payment_redirect' };

  const session = await auth().catch(() => null);
  const user = session?.user;
  if (user?.role === 'admin') return { kind: 'staff' };
  return user?.role === 'customer' && user.id && user.id === booking.userId ? { kind: 'owner' } : null;
}

function PrivateBookingNotice({ refNumber }: { refNumber: string }) {
  return (
    <div className="min-h-screen flex items-center justify-center px-4" style={{ backgroundColor: '#09090B' }}>
      <div className="text-center max-w-md">
        <h1 className="text-2xl font-bold text-[#FAFAFA] mb-4">Booking {refNumber}</h1>
        <p className="text-[#A1A1AA] mb-6">
          For your privacy, booking details are only shown on the device used to book.
          Your confirmation email has the full details and a tracking link.
        </p>
        <Link
          href="/tracking"
          className="inline-block px-6 py-3 bg-[#F97316] text-white font-medium rounded-lg hover:bg-[#EA580C] transition-colors"
        >
          Track a booking
        </Link>
      </div>
    </div>
  );
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { ref } = await params;
  const [booking] = await db
    .select({ sourceApp: bookings.sourceApp })
    .from(bookings)
    .where(eq(bookings.refNumber, ref))
    .limit(1);
  const brand = getBrandBySourceApp(booking?.sourceApp);

  return {
    title: {
      absolute: `Booking ${ref} | ${brand.name}`,
    },
    metadataBase: new URL(brand.productionUrl),
    authors: [{ name: brand.name }],
    creator: brand.name,
    publisher: brand.name,
    robots: { index: false, follow: false },
  };
}

export default async function SuccessPage({ params, searchParams }: PageProps) {
  const { ref } = await params;
  const query = await searchParams;

  // Fetch booking by reference number
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.refNumber, ref))
    .limit(1);

  if (!booking) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4" style={{ backgroundColor: '#09090B' }}>
        <div className="text-center max-w-md">
          <h1 className="text-2xl font-bold text-[#FAFAFA] mb-4">
            Booking Not Found
          </h1>
          <p className="text-[#A1A1AA] mb-6">
            We couldn&apos;t find a booking with reference {ref}. Please check the
            reference number and try again.
          </p>
          <Link
            href="/"
            className="inline-block px-6 py-3 bg-[#F97316] text-white font-medium rounded-lg hover:bg-[#EA580C] transition-colors"
          >
            Return to Homepage
          </Link>
        </div>
      </div>
    );
  }

  const access = await canViewBooking(booking, query);
  if (!access) {
    return <PrivateBookingNotice refNumber={booking.refNumber} />;
  }

  // Fetch tyre details for this booking
  const tyreDetails = await db
    .select({
      brand: tyreProducts.brand,
      pattern: tyreProducts.pattern,
      sizeDisplay: tyreProducts.sizeDisplay,
      quantity: bookingTyres.quantity,
      unitPrice: bookingTyres.unitPrice,
    })
    .from(bookingTyres)
    .leftJoin(tyreProducts, eq(bookingTyres.tyreId, tyreProducts.id))
    .where(eq(bookingTyres.bookingId, booking.id));

  const [succeededPayment] = await db
    .select({
      amount: payments.amount,
      currency: payments.currency,
      status: payments.status,
      stripePiId: payments.stripePiId,
    })
    .from(payments)
    .where(and(eq(payments.bookingId, booking.id), eq(payments.status, 'succeeded')))
    .orderBy(desc(payments.createdAt))
    .limit(1);

  const paymentSummary = await getBookingPaymentSummary(booking);
  const paymentSucceeded = isPaymentFullySettledForInvoice(paymentSummary, booking.status);
  const conversion = paymentSucceeded ? buildBookingConversionPayload({
    refNumber: booking.refNumber,
    customerEmail: booking.customerEmail,
    payment: succeededPayment
      ? { ...succeededPayment, amount: booking.sourceApp === 'duke_street_tyres' ? booking.totalAmount : succeededPayment.amount }
      : null,
    sourceApp: booking.sourceApp,
  }) : null;

  // The invoice, tracking and account links need the booking's access token:
  // the one this viewer came with, or a new one for the owning customer. A
  // payment redirect or staff view gets none, so the page shows no such links.
  // A placeholder name or email (a phone booking) is never shown as the customer's.
  const accessToken = access.kind === 'token'
    ? access.token
    : access.kind === 'owner'
      ? await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber })
      : null;
  const greeting = greetingName(booking.customerName);
  const realEmail = validateRecipientEmail(booking.customerEmail);

  const tyres = tyreDetails.map((t) => ({
    brand: t.brand || '',
    pattern: t.pattern || '',
    sizeDisplay: t.sizeDisplay || '',
    quantity: t.quantity,
    unitPrice: t.unitPrice ? parseFloat(t.unitPrice) : 0,
  }));
  const subtotal = parseFloat(booking.subtotal);
  const tyresTotal = tyres.reduce((sum, tyre) => sum + tyre.unitPrice * tyre.quantity, 0);

  // Transform booking data for client component
  const bookingData = {
    firstName: greeting === 'there' ? null : greeting,
    confirmationEmail: realEmail.ok ? realEmail.email : null,
    accessToken,
    canCreateAccount: !booking.userId && accessToken !== null,
    refNumber: booking.refNumber,
    sourceApp: booking.sourceApp,
    sourceLabel: booking.sourceLabel,
    status: booking.status,
    bookingType: booking.bookingType as 'emergency' | 'scheduled',
    serviceType: booking.serviceType,
    serviceLabel: serviceTypeLabel(booking.bookingType, booking.serviceType),
    addressLine: booking.addressLine,
    location: customerLocationLabel(booking.addressLine),
    priceLines: summaryPriceLines(booking.priceSnapshot, tyresTotal, subtotal),
    distanceMiles: booking.distanceMiles ? parseFloat(booking.distanceMiles) : null,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    scheduledAt: booking.scheduledAt?.toISOString() || null,
    createdAt: booking.createdAt?.toISOString() || new Date().toISOString(),
    subtotal,
    vatAmount: parseFloat(booking.vatAmount),
    totalAmount: parseFloat(booking.totalAmount),
    paymentSucceeded,
    conversion,
    tyres,
  };

  return (
    <Suspense fallback={
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: '#09090B' }}>
        <p className="text-[#A1A1AA]">Loading…</p>
      </div>
    }>
      <SuccessContent booking={bookingData} />
    </Suspense>
  );
}
