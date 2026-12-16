'use client';

/**
 * What a customer without an account gets once a booking is made: its
 * reference to copy, the invoice PDF, a one-tap account, and WhatsApp with
 * the reference already typed. Shared by the location link page and the
 * payment success page. Every call carries the booking's own signed access
 * token, the same capability its success link holds.
 */

import { useEffect, useState } from 'react';
import { Box, Button, Input, Link, Text, VStack } from '@chakra-ui/react';
import { buildWhatsAppHref, DEFAULT_WHATSAPP_PHONE } from '@/lib/contact/whatsapp-options';

const ORANGE = '#F97316';
const PHONE_DISPLAY = '0333 015 2519';
const PHONE_HREF = 'tel:03330152519';

export interface CustomerBookingAccess {
  refNumber: string;
  accessToken: string;
  /** The server says the booking is fully paid, so its invoice exists. */
  invoiceAvailable?: boolean;
}

export function customerInvoiceHref(booking: CustomerBookingAccess): string {
  return `/api/customer-booking/${encodeURIComponent(booking.refNumber)}/invoice?accessToken=${encodeURIComponent(booking.accessToken)}`;
}

export function customerTrackingHref(booking: CustomerBookingAccess): string {
  return `/tracking/${encodeURIComponent(booking.refNumber)}?accessToken=${encodeURIComponent(booking.accessToken)}`;
}

export function whatsAppHrefFor(refNumber: string | null, phone?: string): string {
  const message = refNumber
    ? `Hi, I have a question about my booking ${refNumber}.`
    : 'Hi, I need help with my booking link.';
  return buildWhatsAppHref(message, phone ?? process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ?? DEFAULT_WHATSAPP_PHONE);
}

/** The reference, large, with a copy button. */
export function BookingReference({ refNumber }: { refNumber: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(refNumber);
      setCopied(true);
    } catch {
      // No clipboard (old browser or blocked): the number stays on screen to read.
    }
  }

  return (
    <Box w="100%" bg="#18181B" border="1px solid #27272A" borderRadius="14px" px={5} py={4} textAlign="center">
      <Text color="#A1A1AA" fontSize="xs" fontWeight="600" letterSpacing="0.08em" textTransform="uppercase">
        Booking number
      </Text>
      <Text color="#FAFAFA" fontSize="28px" fontWeight="700" letterSpacing="0.04em" mt={1} data-testid="booking-ref">
        {refNumber}
      </Text>
      <Button
        mt={2}
        size="sm"
        variant="ghost"
        color={copied ? '#22C55E' : ORANGE}
        onClick={() => { void copy(); }}
        aria-live="polite"
      >
        {copied ? 'Copied ✓' : 'Copy number'}
      </Button>
    </Box>
  );
}

/** Downloads the PDF invoice through the booking's signed link. */
/**
 * Fetches the PDF first, so an invoice that is not ready shows a message
 * instead of saving the server's error as a ".pdf" file.
 */
export function InvoiceButton({ booking }: { booking: CustomerBookingAccess }) {
  const [state, setState] = useState<'idle' | 'loading' | 'error' | 'expired'>('idle');

  async function download() {
    setState('loading');
    try {
      const res = await fetch(customerInvoiceHref(booking), { headers: { Accept: 'application/pdf' } });
      if (res.status === 404) {
        setState('expired');
        return;
      }
      if (!res.ok || !(res.headers.get('content-type') ?? '').includes('pdf')) {
        setState('error');
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `INV-${booking.refNumber}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setState('idle');
    } catch {
      setState('error');
    }
  }

  return (
    <VStack gap={2} w="100%" align="stretch">
      <Button
        w="100%"
        h="52px"
        bg="transparent"
        color="#FAFAFA"
        border="1px solid #3F3F46"
        borderRadius="12px"
        fontWeight="600"
        _hover={{ bg: '#18181B', borderColor: ORANGE }}
        loading={state === 'loading'}
        onClick={() => { void download(); }}
      >
        <span aria-hidden="true" style={{ marginRight: 8 }}>🧾</span>
        Download invoice (PDF)
      </Button>
      {state === 'error' || state === 'expired' ? (
        <Text color="red.300" fontSize="sm" textAlign="center" role="alert">
          {state === 'expired' ? PAGE_EXPIRED : 'Your invoice is not ready yet. Please try again later or call us on 0333 015 2519.'}
        </Text>
      ) : null}
    </VStack>
  );
}

const PAGE_EXPIRED = 'This page has expired. Please open the link in your booking message again, or call us on 0333 015 2519.';

type AccountState =
  | { kind: 'idle' }
  | { kind: 'sending'; withEmail: boolean }
  | { kind: 'needs_email'; message: string | null }
  | { kind: 'sent'; email: string }
  | { kind: 'linked' }
  /** `withEmail`: the email field stays, with what was typed. */
  | { kind: 'error'; message: string; withEmail: boolean };

/**
 * One tap: the server emails a link to the booking's address (or the one
 * typed), and the booking joins the account only when that link is used.
 * A booking taken without the customer's email or number asks for both.
 */
export function CreateAccountCard({ booking }: { booking: CustomerBookingAccess }) {
  const [state, setState] = useState<AccountState>({ kind: 'idle' });
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  // Set once the server says this booking has no number to check against.
  const [askPhone, setAskPhone] = useState(false);

  async function request(withEmail: string | null, withPhone: string | null) {
    setState({ kind: 'sending', withEmail: withEmail !== null });
    try {
      const res = await fetch(`/api/customer-booking/${encodeURIComponent(booking.refNumber)}/account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-booking-access': booking.accessToken },
        body: JSON.stringify({ ...(withEmail ? { email: withEmail } : {}), ...(withPhone ? { phone: withPhone } : {}) }),
      });
      const payload = await res.json().catch(() => null) as {
        sent?: unknown; email?: unknown; code?: unknown; error?: unknown; needsPhone?: unknown;
      } | null;
      if (res.ok && payload?.sent === true) {
        setState({ kind: 'sent', email: typeof payload.email === 'string' ? payload.email : withEmail ?? 'your email' });
        return;
      }
      if (payload?.code === 'ALREADY_LINKED') { setState({ kind: 'linked' }); return; }
      if (payload?.code === 'INVALID_EMAIL' || payload?.code === 'INVALID_PHONE') {
        const needsPhone = payload.needsPhone === true;
        setAskPhone(needsPhone);
        // The first tap sends nothing: no message, just the fields.
        const message = payload.code === 'INVALID_PHONE'
          ? (withPhone ? 'Please check the mobile number.' : null)
          : (withEmail ? 'Please check the email address.' : null);
        setState({ kind: 'needs_email', message });
        return;
      }
      const message = res.status === 404
        ? PAGE_EXPIRED
        : typeof payload?.error === 'string' ? payload.error : 'We could not create your account. Please try again.';
      setState({ kind: 'error', message, withEmail: withEmail !== null });
    } catch {
      setState({ kind: 'error', message: 'Network error. Please try again.', withEmail: withEmail !== null });
    }
  }
  const showEmail = state.kind === 'needs_email' || ((state.kind === 'error' || state.kind === 'sending') && state.withEmail);
  const showPhone = showEmail && askPhone;

  return (
    <Box w="100%" bg="linear-gradient(135deg, rgba(249,115,22,0.12), rgba(24,24,27,1) 60%)" border="1px solid #3F3F46" borderRadius="14px" p={5} textAlign="left">
      {state.kind === 'sent' ? (
        <VStack gap={2} align="start" className="tr-fade-in">
          <Text color="#FAFAFA" fontWeight="700">Check your email ✉️</Text>
          <Text color="#A1A1AA" fontSize="sm">
            We sent a link to <Text as="span" color="#FAFAFA" fontWeight="600">{state.email}</Text>. Tap it to finish setting up. Your booking and invoice will be waiting in your account.
          </Text>
        </VStack>
      ) : state.kind === 'linked' ? (
        <VStack gap={2} align="start">
          <Text color="#FAFAFA" fontWeight="700">This booking is already saved to an account</Text>
          <Link href="/login?callbackUrl=%2Fdashboard" color={ORANGE} fontSize="sm" fontWeight="600">Sign in</Link>
        </VStack>
      ) : (
        <VStack gap={3} align="stretch">
          <Box>
            <Text color="#FAFAFA" fontWeight="700">Save this booking to an account</Text>
            <Text color="#A1A1AA" fontSize="sm" mt={1}>
              See your bookings and invoices any time, and book faster next time.
            </Text>
          </Box>
          {showEmail ? (
            <>
              <Input
                type="email"
                inputMode="email"
                autoComplete="email"
                placeholder="your@email.com"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                bg="#09090B"
                borderColor="#3F3F46"
                color="#FAFAFA"
                h="48px"
                borderRadius="10px"
                aria-label="Email address"
              />
              {showPhone ? (
                <Input
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="Mobile number, 07..."
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  bg="#09090B"
                  borderColor="#3F3F46"
                  color="#FAFAFA"
                  h="48px"
                  borderRadius="10px"
                  aria-label="Mobile number"
                />
              ) : null}
              {showPhone ? (
                <Text color="#A1A1AA" fontSize="xs">We&apos;ll ask for this number again when you open the email link, so only you can add this booking.</Text>
              ) : null}
              {state.kind === 'needs_email' && state.message ? <Text color="red.300" fontSize="sm">{state.message}</Text> : null}
            </>
          ) : null}
          {state.kind === 'error' ? <Text color="red.300" fontSize="sm">{state.message}</Text> : null}
          <Button
            h="48px"
            bg={ORANGE}
            color="#09090B"
            fontWeight="700"
            borderRadius="10px"
            _hover={{ bg: '#EA580C' }}
            loading={state.kind === 'sending'}
            disabled={state.kind === 'sending' || (showEmail && !email.trim()) || (showPhone && !phone.trim())}
            onClick={() => { void request(showEmail ? email.trim() : null, showPhone ? phone.trim() : null); }}
          >
            Create my account
          </Button>
        </VStack>
      )}
    </Box>
  );
}

/**
 * Round WhatsApp button, bottom right, with the booking number typed in; a
 * smaller call button above it. Pages that show it hide the site's contact bar.
 */
export function FloatingWhatsAppButton({ refNumber, phone }: { refNumber: string | null; phone?: string }) {
  return (
    <Box
      position="fixed"
      right="16px"
      bottom="calc(20px + env(safe-area-inset-bottom, 0px))"
      zIndex={60}
      display="flex"
      flexDirection="column"
      alignItems="center"
      gap="12px"
    >
      <style>{`
        @keyframes tr-wa-ring { 0% { transform: scale(1); opacity: .55; } 100% { transform: scale(1.65); opacity: 0; } }
        @keyframes tr-wa-in { from { transform: translateY(24px) scale(.6); opacity: 0; } to { transform: none; opacity: 1; } }
        @media (prefers-reduced-motion: reduce) { .tr-wa-ring, .tr-wa-in { animation: none !important; } }
      `}</style>
      <a
        href={PHONE_HREF}
        aria-label={`Call us on ${PHONE_DISPLAY}`}
        className="tr-wa-in"
        style={{
          width: 44, height: 44, borderRadius: '9999px', background: '#27272A', border: '1px solid #3F3F46',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: '0 6px 18px rgba(0,0,0,.45)', animation: 'tr-wa-in .45s .15s cubic-bezier(.2,.9,.3,1.3) both',
        }}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z" fill={ORANGE} />
        </svg>
      </a>
      <a
        href={whatsAppHrefFor(refNumber, phone)}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={refNumber ? `WhatsApp us about booking ${refNumber}` : 'WhatsApp us'}
        className="tr-wa-in"
        style={{
          position: 'relative', width: 60, height: 60, borderRadius: '9999px', background: '#25D366',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: '0 10px 26px rgba(37,211,102,.35), 0 4px 12px rgba(0,0,0,.4)',
          animation: 'tr-wa-in .45s cubic-bezier(.2,.9,.3,1.3) both',
        }}
      >
        <span
          aria-hidden="true"
          className="tr-wa-ring"
          style={{ position: 'absolute', inset: 0, borderRadius: '9999px', border: '2px solid #25D366', animation: 'tr-wa-ring 2.2s ease-out infinite' }}
        />
        <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true">
          <path fill="#fff" d="M16.04 3C8.86 3 3.04 8.8 3.04 15.95c0 2.29.6 4.52 1.75 6.49L3 29l6.75-1.76a13 13 0 0 0 6.29 1.6h.01C23.2 28.84 29 23.04 29 15.9 29 8.8 23.2 3 16.04 3Zm0 23.66h-.01a10.8 10.8 0 0 1-5.5-1.5l-.4-.23-4 1.05 1.07-3.9-.26-.4a10.7 10.7 0 0 1-1.65-5.73c0-5.94 4.85-10.77 10.8-10.77 5.94 0 10.77 4.83 10.77 10.76 0 5.95-4.84 10.72-10.82 10.72Zm5.92-8.05c-.32-.16-1.92-.95-2.22-1.05-.3-.11-.51-.16-.73.16-.21.32-.84 1.05-1.03 1.27-.19.21-.38.24-.7.08-.33-.16-1.37-.5-2.6-1.6-.96-.86-1.61-1.92-1.8-2.24-.19-.32-.02-.5.14-.66.15-.14.33-.38.49-.57.16-.19.21-.32.32-.54.1-.21.05-.4-.03-.56-.08-.16-.73-1.75-1-2.4-.26-.63-.53-.54-.73-.55h-.62c-.21 0-.56.08-.86.4-.3.32-1.13 1.1-1.13 2.69 0 1.58 1.16 3.12 1.32 3.33.16.21 2.28 3.48 5.52 4.88.77.33 1.37.53 1.84.68.77.25 1.48.21 2.03.13.62-.09 1.92-.78 2.19-1.54.27-.76.27-1.4.19-1.54-.08-.13-.29-.21-.62-.37Z" />
        </svg>
      </a>
    </Box>
  );
}
