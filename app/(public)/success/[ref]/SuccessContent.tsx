'use client';

import { useState, useEffect, useMemo } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import {
  Box,
  Container,
  VStack,
  HStack,
  Text,
  Button,
  Spinner,
} from '@chakra-ui/react';
import Link from 'next/link';
import { formatPrice } from '@/lib/pricing-engine';
import { getBrandBySourceApp } from '@/lib/config/site';
import { colorTokens as c } from '@/lib/design-tokens';
import { anim } from '@/lib/animations';
import { trackBookingConversion } from '@/lib/analytics/gtag';
import type { BookingConversionPayload } from '@/lib/analytics/booking-conversion';
import {
  BookingReference,
  CreateAccountCard,
  FloatingWhatsAppButton,
  InvoiceButton,
  customerTrackingHref,
} from '@/components/booking/CustomerBookingExtras';

const TRACKING_STATUSES = [
  'driver_assigned',
  'en_route',
  'arrived',
  'in_progress',
  'completed',
];

interface TyreDetail {
  brand: string;
  pattern: string;
  sizeDisplay: string;
  quantity: number;
  unitPrice: number;
}

interface BookingData {
  /** First name to thank, or null for a placeholder name. */
  firstName: string | null;
  /** Where the confirmation email goes, or null for a placeholder address. */
  confirmationEmail: string | null;
  /** This booking's access token, for the invoice, tracking and account links; null hides them. */
  accessToken: string | null;
  /** A booking made without an account can be saved to one. */
  canCreateAccount: boolean;
  refNumber: string;
  sourceApp: string;
  sourceLabel: string;
  status: string;
  bookingType: 'emergency' | 'scheduled';
  serviceType: string;
  addressLine: string;
  distanceMiles: number | null;
  customerName: string;
  customerEmail: string;
  scheduledAt: string | null;
  createdAt: string;
  subtotal: number;
  vatAmount?: number; // Deprecated - VAT removed from system
  totalAmount: number;
  paymentSucceeded: boolean;
  conversion: BookingConversionPayload | null;
  tyres: TyreDetail[];
}

interface SuccessContentProps {
  booking: BookingData;
}

function readBookingConversionPayload(value: unknown): BookingConversionPayload | null {
  if (!value || typeof value !== 'object') return null;
  const payload = value as {
    transactionId?: unknown;
    value?: unknown;
    currency?: unknown;
    email?: unknown;
    paymentIntentId?: unknown;
    sourceApp?: unknown;
  };
  if (typeof payload.transactionId !== 'string' || !payload.transactionId.trim()) return null;
  if (payload.currency !== 'GBP') return null;
  if (typeof payload.value !== 'number' || !Number.isFinite(payload.value) || payload.value <= 0) {
    return null;
  }

  return {
    transactionId: payload.transactionId,
    value: payload.value,
    currency: 'GBP',
    email: typeof payload.email === 'string' ? payload.email : undefined,
    paymentIntentId: typeof payload.paymentIntentId === 'string' ? payload.paymentIntentId : null,
    sourceApp: typeof payload.sourceApp === 'string' ? payload.sourceApp : undefined,
  };
}

export function SuccessContent({ booking }: SuccessContentProps) {
  const brand = getBrandBySourceApp(booking.sourceApp);
  const searchParams = useSearchParams();
  const router = useRouter();
  const paymentIntent = searchParams.get('payment_intent');
  const redirectStatus = searchParams.get('redirect_status');
  const failedStripeRedirect = Boolean(redirectStatus && redirectStatus !== 'succeeded');
  const etaMinutes = useMemo(() => {
    if (booking.bookingType !== 'emergency' || !booking.distanceMiles) return null;
    const baseTime = 30; // minutes for driver preparation
    const travelTime = Math.ceil(booking.distanceMiles * 2); // ~30mph average
    return baseTime + travelTime;
  }, [booking.bookingType, booking.distanceMiles]);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(
    failedStripeRedirect ? 'Payment was not completed. Check the payment status before retrying.' : null,
  );
  const [confirmedStatus, setConfirmedStatus] = useState<string>(booking.status);
  const [paymentConfirmed, setPaymentConfirmed] = useState(booking.paymentSucceeded);
  const [serverConversion, setServerConversion] = useState<BookingConversionPayload | null>(
    booking.conversion,
  );
  const [redirectCountdown, setRedirectCountdown] = useState(8);
  // A customer without an account stays here: the number, invoice and
  // account offer would otherwise vanish after a few seconds.
  const [redirectCancelled, setRedirectCancelled] = useState(booking.canCreateAccount);
  const access = useMemo(
    () => (booking.accessToken ? { refNumber: booking.refNumber, accessToken: booking.accessToken } : null),
    [booking.refNumber, booking.accessToken],
  );
  const trackingHref = access ? customerTrackingHref(access) : `/tracking/${encodeURIComponent(booking.refNumber)}`;
  const showAccount = Boolean(access && booking.canCreateAccount);
  const thanks = booking.firstName ? `Thank you, ${booking.firstName}.` : 'Thank you.';

  // Check if tracking is available
  const isTrackingAvailable = TRACKING_STATUSES.includes(confirmedStatus);
  const isPaid = paymentConfirmed;
  const isClosedBooking = !isPaid
    && ['cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial'].includes(confirmedStatus);
  const paymentNotCompleted = failedStripeRedirect && !isPaid && !isClosedBooking;

  // router.refresh receives current server payment evidence after a webhook.
  useEffect(() => {
    setConfirmedStatus(booking.status);
    setPaymentConfirmed(booking.paymentSucceeded);
    setServerConversion(booking.conversion);
  }, [booking.status, booking.paymentSucceeded, booking.conversion]);

  useEffect(() => {
    if (isPaid || ['cancelled', 'refunded', 'refunded_partial'].includes(booking.status)) return;
    let attempts = 0;
    const interval = setInterval(() => {
      attempts += 1;
      router.refresh();
      if (attempts >= 60) clearInterval(interval);
    }, 3000);
    return () => clearInterval(interval);
  }, [isPaid, booking.status, router]);

  useEffect(() => {
    if (!serverConversion) return;
    const trackConfirmedBooking = () => trackBookingConversion(
        serverConversion.transactionId,
        serverConversion.value,
        serverConversion.email ?? booking.customerEmail,
        serverConversion.sourceApp ?? booking.sourceApp,
      );
    trackConfirmedBooking();
    // A visitor can accept on the currently displayed, server-verified receipt.
    window.addEventListener('cookie-consent-updated', trackConfirmedBooking);
    return () => window.removeEventListener('cookie-consent-updated', trackConfirmedBooking);
  }, [serverConversion, booking.customerEmail, booking.sourceApp]);

  // A paid booking's wizard draft is finished. Left in place (the wizard only
  // clears it on the in-page payment path), a later visit to /book reopened
  // this booking's checkout.
  useEffect(() => {
    if (!isPaid) return;
    try {
      const raw = localStorage.getItem(brand.bookingDraftKey);
      if (raw && JSON.parse(raw)?.state?.refNumber === booking.refNumber) {
        localStorage.removeItem(brand.bookingDraftKey);
      }
    } catch {
      // Storage unavailable or an unreadable draft: nothing to clear.
    }
  }, [isPaid, brand.bookingDraftKey, booking.refNumber]);

  // Auto-redirect countdown once payment is confirmed
  useEffect(() => {
    if (!isPaid || confirming || redirectCancelled) return;

    const interval = setInterval(() => {
      setRedirectCountdown(prev => {
        if (prev === null || prev <= 1) {
          clearInterval(interval);
          // Redirect to tracking page
          router.push(trackingHref);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [isPaid, confirming, redirectCancelled, router, trackingHref]);

  // On mount: if booking is still awaiting_payment AND we have Stripe redirect params, confirm it
  useEffect(() => {
    if (paymentConfirmed) return;
    if (!paymentIntent) return;

    // Do not attempt confirmation if Stripe redirect clearly failed
    if (failedStripeRedirect) return;

    async function confirmPayment() {
      setConfirming(true);
      setConfirmError(null);
      try {
        const res = await fetch('/api/bookings/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bookingId: booking.refNumber,
            paymentIntentId: paymentIntent,
            redirectStatus,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Confirmation failed');
        if (typeof data.status === 'string') setConfirmedStatus(data.status);
        setPaymentConfirmed(data.paymentConfirmed === true);
        const conversion = readBookingConversionPayload(data.conversion);
        if (data.paymentConfirmed === true && conversion) {
          setServerConversion(conversion);
        }
      } catch (err) {
        setConfirmError(err instanceof Error ? err.message : 'Confirmation failed');
      } finally {
        setConfirming(false);
      }
    }

    confirmPayment();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Generate ICS file for calendar
  const generateICS = () => {
    if (!booking.scheduledAt) return;

    const startDate = new Date(booking.scheduledAt);
    const endDate = new Date(startDate.getTime() + 60 * 60 * 1000); // +1 hour

    const formatICSDate = (date: Date) => {
      return date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    };

    const icsContent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:-//${brand.name}//Booking//EN`,
      'BEGIN:VEVENT',
      `UID:${booking.refNumber}@${brand.canonicalHost}`,
      `DTSTAMP:${formatICSDate(new Date())}`,
      `DTSTART:${formatICSDate(startDate)}`,
      `DTEND:${formatICSDate(endDate)}`,
      `SUMMARY:${brand.name} - Mobile Tyre Fitting`,
      `DESCRIPTION:Booking Reference: ${booking.refNumber}\\nAddress: ${booking.addressLine}\\nService: ${booking.serviceType}`,
      `LOCATION:${booking.addressLine}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${brand.key.replace(/_/g, '-')}-${booking.refNumber}.ics`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Show spinner while confirming payment
  if (confirming) {
    return (
      <Container maxW="container.md" py={24}>
        <VStack gap={4}>
          <Spinner size="xl" color={c.accent} />
          <Text color={c.muted}>Confirming your payment…</Text>
        </VStack>
      </Container>
    );
  }

  return (
    <Container maxW="container.md" py={12}>
      <VStack gap={8} align="stretch">
        {/* Confirmation error banner */}
        {confirmError && !paymentNotCompleted && !isPaid && (
          <Box p={4} bg="rgba(239,68,68,0.15)" borderRadius="lg" textAlign="center">
            <Text color="red.400" fontWeight="500">
              We couldn&apos;t verify your payment automatically. Don&apos;t worry — if
              the payment went through, it will be confirmed shortly.
            </Text>
          </Box>
        )}

        {/* The bank or payment page reported a failed or cancelled payment. */}
        {paymentNotCompleted && (
          <Box p={4} bg="rgba(239,68,68,0.15)" borderRadius="lg" textAlign="center">
            <Text color="red.400" fontWeight="600" mb={1}>
              Your payment did not go through
            </Text>
            <Text color={c.muted} fontSize="sm" mb={3}>
              Your booking is not confirmed yet. You can try the payment again, or call us on{' '}
              {brand.phoneDisplay} for help.
            </Text>
            <Link href="/book" style={{ color: c.accent, fontWeight: 600 }}>
              Try payment again
            </Link>
          </Box>
        )}

        {/* Success Header */}
        <Box textAlign="center" style={anim.scaleIn('0.6s')}>
          <Text fontSize="lg" color={isPaid ? 'green.400' : 'yellow.400'} fontWeight="500" mb={2}>
            {isPaid
              ? 'Booking Confirmed'
              : isClosedBooking
                ? 'This Booking Is No Longer Active'
                : paymentNotCompleted
                  ? 'Payment Not Completed'
                  : 'Booking Received — Awaiting Payment Confirmation'}
          </Text>
          <Box maxW="360px" mx="auto" my={3}>
            <BookingReference refNumber={booking.refNumber} />
          </Box>
          {isPaid ? (
            <Text color={c.muted}>
              {thanks}{' '}
              {booking.confirmationEmail
                ? `Your confirmation email is on its way to ${booking.confirmationEmail}.`
                : 'Keep your booking number handy if you need to contact us.'}
            </Text>
          ) : (
            <Text color={c.muted}>
              {thanks}{' '}
              {booking.confirmationEmail
                ? `Once payment is confirmed, you will receive a confirmation email at ${booking.confirmationEmail}.`
                : 'This page will update once your payment is confirmed.'}
            </Text>
          )}
        </Box>

        {/* Invoice and a one-tap account, once the booking is real. */}
        {access && (isPaid || (showAccount && !isClosedBooking && !paymentNotCompleted)) && (
          <VStack gap={3} align="stretch" style={anim.fadeUp('0.5s', '0.15s')}>
            {isPaid ? <InvoiceButton booking={access} /> : null}
            {showAccount && !isClosedBooking && !paymentNotCompleted
              ? <CreateAccountCard booking={access} />
              : null}
          </VStack>
        )}

        {/* Auto-redirect countdown */}
        {isPaid && !redirectCancelled && redirectCountdown > 0 && (
          <Box textAlign="center" p={4} bg={c.surface} borderRadius="lg" style={anim.fadeUp('0.5s')}>
            <Text color={c.muted} fontSize="sm">
              Redirecting to booking details in <Text as="span" fontWeight="700" color={c.accent}>{redirectCountdown}</Text> seconds...
            </Text>
            <Button
              variant="ghost"
              size="sm"
              mt={2}
              color={c.muted}
              onClick={() => setRedirectCancelled(true)}
            >
              Cancel redirect
            </Button>
          </Box>
        )}

        {/* ETA for Emergency Bookings — only show once payment is confirmed */}
        {isPaid && booking.bookingType === 'emergency' && (
          <Box textAlign="center" p={6} bg="rgba(249,115,22,0.1)" borderRadius="lg">
            <Text color={c.accent} fontWeight="500" mb={1}>
              Estimated Arrival Time
            </Text>
            <EmergencyCountdown
              createdAt={booking.createdAt}
              etaMinutes={etaMinutes}
            />
            <Text fontSize="sm" color={c.muted} mt={2}>
              A driver will be assigned shortly and head to your location
            </Text>
          </Box>
        )}

        {/* Scheduled Time — only show once payment is confirmed */}
        {isPaid && booking.bookingType === 'scheduled' && booking.scheduledAt && (
          <Box textAlign="center" p={6} bg={c.surface} borderRadius="lg">
            <Text color={c.muted} fontWeight="500" mb={2}>
              Scheduled Appointment
            </Text>
            <Text fontSize="2xl" fontWeight="700" mb={4} color={c.text}>
              {new Date(booking.scheduledAt).toLocaleDateString('en-GB', {
                weekday: 'long',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
              })}
              <br />
              {new Date(booking.scheduledAt).toLocaleTimeString('en-GB', {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </Text>
            <Button colorPalette="orange" onClick={generateICS}>
              Add to Calendar
            </Button>
          </Box>
        )}

        {/* Booking Summary */}
        <Box
          borderWidth="1px"
          borderColor={c.border}
          borderRadius="lg"
          overflow="hidden"
          style={anim.fadeUp('0.6s', '0.2s')}
        >
          <Box p={4} bg={c.surface} borderBottomWidth="1px" borderColor={c.border}>
            <Text fontWeight="600" color={c.text}>Booking Summary</Text>
          </Box>

          <VStack gap={0} align="stretch">
            {/* Service Type */}
            <HStack justify="space-between" p={4} borderBottomWidth="1px" borderColor={c.border}>
              <Text color={c.muted}>Service Type</Text>
              <Text fontWeight="500" textTransform="capitalize" color={c.text}>
                {booking.bookingType} - {booking.serviceType}
              </Text>
            </HStack>

            {/* Location */}
            <HStack justify="space-between" p={4} borderBottomWidth="1px" borderColor={c.border}>
              <Text color={c.muted}>Location</Text>
              <Text fontWeight="500" textAlign="right" maxW="60%" color={c.text}>
                {booking.addressLine}
              </Text>
            </HStack>

            {/* Tyres */}
            {booking.tyres.length > 0 && (
              <Box p={4} borderBottomWidth="1px" borderColor={c.border}>
                <Text color={c.muted} mb={2}>Tyres</Text>
                <VStack align="stretch" gap={2}>
                  {booking.tyres.map((tyre, index) => (
                    <HStack key={index} justify="space-between">
                      <Box>
                        <Text fontWeight="500" color={c.text}>
                          {tyre.brand} {tyre.pattern}
                        </Text>
                        <Text fontSize="sm" color={c.muted}>
                          {tyre.sizeDisplay} x {tyre.quantity}
                        </Text>
                      </Box>
                      <Text fontWeight="500" color={c.text}>
                        {formatPrice(tyre.unitPrice * tyre.quantity)}
                      </Text>
                    </HStack>
                  ))}
                </VStack>
              </Box>
            )}

            {/* Pricing */}
            <HStack justify="space-between" p={4} borderBottomWidth="1px" borderColor={c.border}>
              <Text color={c.muted}>Subtotal</Text>
              <Text color={c.text}>{formatPrice(booking.subtotal)}</Text>
            </HStack>

            <HStack justify="space-between" p={4} bg={isPaid ? c.accent : c.surface} borderTopWidth={isPaid ? '0' : '1px'} borderColor={c.border}>
              <Text fontWeight="600" color={isPaid ? c.bg : c.text}>
                {isPaid ? 'Total Paid' : 'Total Due'}
              </Text>
              <Text fontWeight="700" fontSize="lg" color={isPaid ? c.bg : c.accent}>
                {formatPrice(booking.totalAmount)}
              </Text>
            </HStack>
          </VStack>
        </Box>

        {/* Tracking Button */}
        <Box style={anim.fadeUp('0.5s', '0.4s')}>
          {isTrackingAvailable ? (
            <Link href={trackingHref}>
              <Button colorPalette="orange" width="full" size="lg">
                Track Your Driver
              </Button>
            </Link>
          ) : (
            <Button
              variant="outline"
              width="full"
              size="lg"
              disabled
              style={{ color: '#ffffff' }}
            >
              Live Tracking - Available Once Driver Assigned
            </Button>
          )}
        </Box>

        {/* Help Links */}
        <VStack gap={2} fontSize="sm" color={c.muted} textAlign="center">
          <Text>
            Questions? Call us on {brand.phoneDisplay}
          </Text>
          <Link href="/" style={{ textDecoration: 'underline' }}>
            Return to Homepage
          </Link>
        </VStack>
      </VStack>
      <FloatingWhatsAppButton refNumber={booking.refNumber} phone={brand.whatsappPhone} />
    </Container>
  );
}

interface EmergencyCountdownProps {
  createdAt: string;
  etaMinutes: number | null;
}

function EmergencyCountdown({ createdAt, etaMinutes }: EmergencyCountdownProps) {
  const [remaining, setRemaining] = useState<number | null>(null);

  useEffect(() => {
    if (!etaMinutes) return;

    const createdTime = new Date(createdAt).getTime();
    const arrivalTime = createdTime + etaMinutes * 60 * 1000;

    const updateRemaining = () => {
      const now = Date.now();
      const diff = Math.max(0, Math.floor((arrivalTime - now) / 1000 / 60));
      setRemaining(diff);
    };

    updateRemaining();
    const interval = setInterval(updateRemaining, 60000); // Update every minute

    return () => clearInterval(interval);
  }, [createdAt, etaMinutes]);

  if (remaining === null || etaMinutes === null) {
    return (
      <Text fontSize="3xl" fontWeight="700" color={c.accent}>
        Calculating...
      </Text>
    );
  }

  if (remaining === 0) {
    return (
      <Text fontSize="3xl" fontWeight="700" color={c.accent}>
        Arriving now
      </Text>
    );
  }

  return (
    <Text fontSize="3xl" fontWeight="700" color={c.accent}>
      ~{remaining} minutes
    </Text>
  );
}
