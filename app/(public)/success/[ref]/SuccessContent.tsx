'use client';

import { useState, useEffect, useMemo, useSyncExternalStore } from 'react';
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
import type { SummaryPriceLines } from '@/lib/booking/success-summary';
import { CUSTOMER_APP_STORE_ID } from '@/lib/app-store/types';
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

/** A paid booking waits on this page for its driver: how often to look, and for how long. */
const DRIVER_CHECK_MS = 20_000;
const DRIVER_CHECK_FOR_MS = 6 * 60 * 60_000;
const CLOSED_STATUSES = ['cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial'];
const CUSTOMER_APP_URL = `https://apps.apple.com/gb/app/tyre-rescue/id${CUSTOMER_APP_STORE_ID}`;
const DRIVER_POPUP_SEEN_KEY = (refNumber: string) => `tr-driver-popup-seen:${refNumber}`;

const DRIVER_HEADLINES: Record<string, string> = {
  driver_assigned: 'Your driver has been assigned',
  en_route: 'Your driver is on the way',
  arrived: 'Your driver has arrived',
  in_progress: 'Your driver is working on your car',
};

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
  /** "Emergency · Tyre replacement". */
  serviceLabel: string;
  addressLine: string;
  /** The address, or "Your shared location" with a map link for a GPS share. */
  location: { text: string; mapsHref: string | null };
  /** Fitting and call-out, and any discount; null shows tyres and totals only. */
  priceLines: SummaryPriceLines | null;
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

  // Paid emergency job waiting for a driver: keep looking, so the tracking
  // button and the driver pop-up appear without the customer reloading. Only
  // while the page is on screen, and again as soon as they come back to it,
  // for up to DRIVER_CHECK_FOR_MS. A scheduled job gets its driver near the
  // appointment, maybe days later: the page shows the pop-up when it is next
  // opened instead.
  const waitingForDriver = isPaid
    && booking.bookingType === 'emergency'
    && !isTrackingAvailable
    && !CLOSED_STATUSES.includes(confirmedStatus);
  useEffect(() => {
    if (!waitingForDriver) return;
    const startedAt = Date.now();
    function look() {
      if (Date.now() - startedAt > DRIVER_CHECK_FOR_MS) { stop(); return; }
      if (document.visibilityState === 'visible') router.refresh();
    }
    const interval = setInterval(look, DRIVER_CHECK_MS);
    function stop() {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', look);
    }
    document.addEventListener('visibilitychange', look);
    return stop;
  }, [waitingForDriver, router]);

  // Once a driver is on the job: a pop-up with the booking number, tracking
  // and the iPhone app, shown once per booking on this device.
  const driverHeadline = isPaid ? DRIVER_HEADLINES[confirmedStatus] ?? null : null;
  // The server renders it as seen, so the pop-up only ever opens in the browser.
  const driverPopupSeen = useSyncExternalStore(
    subscribeToStorage,
    () => readDriverPopupSeen(booking.refNumber),
    () => true,
  );
  const [driverPopupClosed, setDriverPopupClosed] = useState(false);
  const driverPopupOpen = Boolean(driverHeadline) && !driverPopupSeen && !driverPopupClosed;
  const closeDriverPopup = () => {
    setDriverPopupClosed(true);
    try {
      localStorage.setItem(DRIVER_POPUP_SEEN_KEY(booking.refNumber), String(Date.now()));
    } catch {
      // Nothing to keep: it may show again on the next visit.
    }
  };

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
              {driverHeadline
                ? `${driverHeadline}. Tap Track Your Driver to follow them live.`
                : 'A driver will be assigned shortly and head to your location'}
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
              <Text fontWeight="500" textAlign="right" color={c.text}>
                {booking.serviceLabel}
              </Text>
            </HStack>

            {/* Location */}
            <HStack justify="space-between" p={4} borderBottomWidth="1px" borderColor={c.border}>
              <Text color={c.muted}>Location</Text>
              <VStack gap={0} align="end" maxW="60%">
                <Text fontWeight="500" textAlign="right" color={c.text}>
                  {booking.location.text}
                </Text>
                {booking.location.mapsHref ? (
                  <a href={booking.location.mapsHref} target="_blank" rel="noopener noreferrer" style={{ color: c.accent, fontSize: '14px', fontWeight: 600 }}>
                    View on map
                  </a>
                ) : null}
              </VStack>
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

            {/* Fitting and call-out, then any discount, so the rows add up to the total. */}
            {booking.priceLines ? (
              <HStack justify="space-between" p={4} borderBottomWidth="1px" borderColor={c.border}>
                <Text color={c.muted}>Fitting &amp; call-out</Text>
                <Text color={c.text}>{formatPrice(booking.priceLines.fittingAndCallout)}</Text>
              </HStack>
            ) : null}
            {booking.priceLines && booking.priceLines.adjustment !== 0 ? (
              <HStack justify="space-between" p={4} borderBottomWidth="1px" borderColor={c.border}>
                <Text color={booking.priceLines.adjustment < 0 ? 'green.400' : c.muted}>
                  {booking.priceLines.adjustment < 0 ? 'Discount' : 'Price adjustment'}
                </Text>
                <Text color={booking.priceLines.adjustment < 0 ? 'green.400' : c.text}>
                  {booking.priceLines.adjustment < 0
                    ? `−${formatPrice(Math.abs(booking.priceLines.adjustment))}`
                    : `+${formatPrice(booking.priceLines.adjustment)}`}
                </Text>
              </HStack>
            ) : null}

            {/* Pricing */}
            {Math.abs(booking.subtotal - booking.totalAmount) > 0.005 || !booking.priceLines ? (
              <HStack justify="space-between" p={4} borderBottomWidth="1px" borderColor={c.border}>
                <Text color={c.muted}>Subtotal</Text>
                <Text color={c.text}>{formatPrice(booking.subtotal)}</Text>
              </HStack>
            ) : null}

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
            <VStack gap={2} align="stretch">
              <Button
                variant="outline"
                width="full"
                size="lg"
                disabled
                style={{ color: '#ffffff' }}
              >
                Live Tracking - Available Once Driver Assigned
              </Button>
              {waitingForDriver ? (
                <Text fontSize="xs" color={c.muted} textAlign="center">
                  Keep this page open: it updates by itself when your driver is assigned.
                </Text>
              ) : null}
            </VStack>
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
      {driverPopupOpen && driverHeadline ? (
        <DriverAssignedPopup
          headline={driverHeadline}
          refNumber={booking.refNumber}
          trackingHref={trackingHref}
          showApp={isIosDevice()}
          onClose={closeDriverPopup}
        />
      ) : null}
    </Container>
  );
}

function subscribeToStorage(onChange: () => void) {
  window.addEventListener('storage', onChange);
  return () => window.removeEventListener('storage', onChange);
}

function readDriverPopupSeen(refNumber: string): boolean {
  try {
    return Boolean(localStorage.getItem(DRIVER_POPUP_SEEN_KEY(refNumber)));
  } catch {
    return false;
  }
}

/** The customer app is iPhone only. Called only in the browser (the pop-up never renders on the server). */
function isIosDevice(): boolean {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * Shown once a driver is on the job: the booking number to copy (the app
 * asks for it), live tracking, and the customer iPhone app.
 */
function DriverAssignedPopup({ headline, refNumber, trackingHref, showApp, onClose }: {
  headline: string;
  refNumber: string;
  trackingHref: string;
  showApp: boolean;
  onClose: () => void;
}) {
  return (
    <Box
      position="fixed"
      inset="0"
      zIndex={1500}
      bg="rgba(9,9,11,0.72)"
      backdropFilter="blur(10px)"
      display="flex"
      alignItems="center"
      justifyContent="center"
      px={4}
      role="dialog"
      aria-modal="true"
      aria-label={headline}
    >
      <Box
        w="full"
        maxW="440px"
        bg="linear-gradient(145deg, rgba(39,39,42,0.98), rgba(9,9,11,0.98))"
        borderRadius="14px"
        borderWidth="1px"
        borderColor="rgba(249,115,22,0.38)"
        boxShadow="0 28px 90px rgba(0,0,0,0.52)"
        p={5}
        style={anim.scaleIn('0.35s')}
      >
        <VStack gap={4} align="stretch">
          <Box textAlign="center">
            <Text fontSize="xl" fontWeight="800" color={c.text}>{headline}</Text>
            <Text fontSize="sm" color={c.muted} mt={1}>Follow your driver live on the map.</Text>
          </Box>
          <BookingReference refNumber={refNumber} />
          <Link href={trackingHref} onClick={onClose}>
            <Button colorPalette="orange" width="full" size="lg">
              Track Your Driver
            </Button>
          </Link>
          {showApp ? (
            <Box borderWidth="1px" borderColor={c.border} borderRadius="12px" p={4}>
              <Text fontWeight="700" color={c.text}>Get the Tyre Rescue app</Text>
              <Text fontSize="sm" color={c.muted} mt={1}>
                The smoothest live tracking and updates. Open the app and enter your booking number.
              </Text>
              <a href={CUSTOMER_APP_URL} onClick={onClose} style={{ display: 'block', marginTop: '12px' }}>
                <Button variant="outline" width="full" borderColor={c.border} color={c.text}>
                  Download on the App Store
                </Button>
              </a>
            </Box>
          ) : null}
          <Button variant="ghost" color={c.muted} onClick={onClose}>
            Close
          </Button>
        </VStack>
      </Box>
    </Box>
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
