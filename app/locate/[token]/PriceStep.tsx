'use client';

import { useEffect, useRef, useState } from 'react';
import { Box, Button, Link, Text, VStack } from '@chakra-ui/react';

export interface CustomerPrice {
  totalPence: number;
  total: number;
  subtotal: number;
  vatAmount: number;
  lines: Array<{ label: string; amount: number }>;
  tyres: Array<{ size: string; brand: string | null; quantity: number }>;
  bookingType: 'emergency' | 'scheduled';
  scheduledAt: string | null;
  etaMinutes: number | null;
  expiresAt: string | null;
}

/** Where the page starts, from the server. */
export type PriceStart =
  | { state: 'offer'; price: CustomerPrice | null }
  | { state: 'manual' }
  | { state: 'awaiting_payment'; price: CustomerPrice }
  | { state: 'paid' }
  | { state: 'booked' }
  | { state: 'pay_on_site' };

type View =
  | { kind: 'ready' }
  | { kind: 'working' }
  | { kind: 'priced'; price: CustomerPrice; notice: string | null }
  | { kind: 'awaiting'; price: CustomerPrice; notice: string | null }
  | { kind: 'manual' }
  | { kind: 'paid' }
  | { kind: 'booked' }
  | { kind: 'pay_on_site' }
  | { kind: 'closed'; message: string };

/** The animation runs at least this long, so it reads as work and not a flash. */
const MIN_WORKING_MS = 2600;
const WORKING_STEPS = ['Checking tyres in stock', 'Finding your nearest fitter', 'Working out your price'];
const STEP_EVERY_MS = 850;
const PHONE = '0333 015 2519';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The price as the server sent it, or null if it is not one. */
export function readCustomerPrice(value: unknown): CustomerPrice | null {
  const price = asRecord(value);
  if (!price) return null;
  const totalPence = numberOrNull(price.totalPence);
  const total = numberOrNull(price.total);
  const subtotal = numberOrNull(price.subtotal);
  const vatAmount = numberOrNull(price.vatAmount);
  if (totalPence == null || total == null || subtotal == null || vatAmount == null || totalPence <= 0) return null;
  const lines = (Array.isArray(price.lines) ? price.lines : []).flatMap((item) => {
    const line = asRecord(item);
    const amount = numberOrNull(line?.amount);
    return line && typeof line.label === 'string' && amount != null ? [{ label: line.label, amount }] : [];
  });
  const tyres = (Array.isArray(price.tyres) ? price.tyres : []).flatMap((item) => {
    const tyre = asRecord(item);
    const quantity = numberOrNull(tyre?.quantity);
    return tyre && typeof tyre.size === 'string' && quantity != null
      ? [{ size: tyre.size, brand: typeof tyre.brand === 'string' ? tyre.brand : null, quantity }]
      : [];
  });
  return {
    totalPence,
    total,
    subtotal,
    vatAmount,
    lines,
    tyres,
    bookingType: price.bookingType === 'scheduled' ? 'scheduled' : 'emergency',
    scheduledAt: typeof price.scheduledAt === 'string' ? price.scheduledAt : null,
    etaMinutes: numberOrNull(price.etaMinutes),
    expiresAt: typeof price.expiresAt === 'string' ? price.expiresAt : null,
  };
}

export function readPriceStart(value: unknown): PriceStart | null {
  const step = asRecord(value);
  switch (step?.state) {
    case 'offer': return { state: 'offer', price: readCustomerPrice(step.price) };
    case 'awaiting_payment': {
      const price = readCustomerPrice(step.price);
      return price ? { state: 'awaiting_payment', price } : null;
    }
    case 'manual': return { state: 'manual' };
    case 'paid': return { state: 'paid' };
    case 'booked': return { state: 'booked' };
    case 'pay_on_site': return { state: 'pay_on_site' };
    default: return null;
  }
}

function pounds(amount: number): string {
  return `£${amount.toFixed(2)}`;
}

function viewFor(start: PriceStart, notice: string | null): View {
  switch (start.state) {
    case 'offer': return start.price ? { kind: 'priced', price: start.price, notice } : { kind: 'ready' };
    case 'awaiting_payment': return { kind: 'awaiting', price: start.price, notice };
    case 'manual': return { kind: 'manual' };
    case 'paid': return { kind: 'paid' };
    case 'booked': return { kind: 'booked' };
    case 'pay_on_site': return { kind: 'pay_on_site' };
  }
}

function startView(start: PriceStart, paymentCancelled: boolean): View {
  return viewFor(start, paymentCancelled ? 'Payment was not completed. You can try again.' : null);
}

/** After a refused payment: say so only when the amount really moved. */
function updatedNotice(before: number, after: number): string {
  return after === before
    ? 'Your price was refreshed. Tap pay to continue.'
    : 'Your price was updated. Please check it before paying.';
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PriceStepProps {
  token: string;
  start: PriceStart;
  /** Back from Stripe without paying. */
  paymentCancelled: boolean;
}

export function PriceStep({ token, start, paymentCancelled }: PriceStepProps) {
  const [view, setView] = useState<View>(() => startView(start, paymentCancelled));
  const [stepsDone, setStepsDone] = useState(0);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);

  // Back from the payment page through the browser's page cache: the buttons
  // must work again.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      busy.current = false;
      setPaying(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  useEffect(() => {
    if (view.kind !== 'working') return;
    const timers = WORKING_STEPS.slice(0, -1).map((_, index) =>
      setTimeout(() => setStepsDone(index + 1), STEP_EVERY_MS * (index + 1)));
    return () => timers.forEach(clearTimeout);
  }, [view.kind]);

  /** `shownBefore`: the amount the customer saw before a refused payment. */
  async function getPrice(shownBefore: number | null = null) {
    if (busy.current) return;
    busy.current = true;
    setError('');
    setStepsDone(0);
    setView({ kind: 'working' });
    const started = Date.now();
    let next: View;
    try {
      const res = await fetch(`/api/location-share/${token}/quote`, { method: 'POST' });
      const payload = asRecord(await res.json().catch(() => null));
      const price = readCustomerPrice(payload?.price);
      const finalized = res.status === 409 && payload?.code === 'FINALIZED' ? readPriceStart(payload.state) : null;
      if (res.ok && payload?.priced === true && price) {
        next = { kind: 'priced', price, notice: shownBefore == null ? null : updatedNotice(shownBefore, price.totalPence) };
      } else if (res.ok && payload?.priced === false) {
        next = { kind: 'manual' };
      } else if (finalized) {
        // Already a booking: its own amount, or where it stands.
        const amount = finalized.state === 'awaiting_payment' ? finalized.price.totalPence : null;
        next = viewFor(finalized, shownBefore != null && amount != null ? updatedNotice(shownBefore, amount) : null);
      } else if (res.status === 409) {
        next = { kind: 'closed', message: typeof payload?.error === 'string' ? payload.error : `Please call us on ${PHONE}.` };
      } else {
        setError(typeof payload?.error === 'string' ? payload.error : 'We could not work out your price. Please try again.');
        next = { kind: 'ready' };
      }
    } catch {
      setError('Network error. Please try again.');
      next = { kind: 'ready' };
    }
    const left = MIN_WORKING_MS - (Date.now() - started);
    if (left > 0) await wait(left);
    setStepsDone(WORKING_STEPS.length);
    await wait(350);
    setView(next);
    busy.current = false;
  }

  /** `totalPence`: the amount on screen. The server only compares it. */
  async function pay(totalPence: number) {
    if (busy.current) return;
    busy.current = true;
    setPaying(true);
    setError('');
    try {
      const res = await fetch(`/api/location-share/${token}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ totalPence }),
      });
      const payload = asRecord(await res.json().catch(() => null));
      if (res.ok && typeof payload?.checkoutUrl === 'string') {
        // Stays "busy" while the browser leaves for the payment page.
        window.location.assign(payload.checkoutUrl);
        return;
      }
      busy.current = false;
      setPaying(false);
      if (res.ok && payload?.state === 'paid') { setView({ kind: 'paid' }); return; }
      if (res.ok && payload?.state === 'booked') { setView({ kind: 'booked' }); return; }
      if (res.ok && payload?.state === 'pay_on_site') { setView({ kind: 'pay_on_site' }); return; }
      if (res.status === 409 && (payload?.code === 'PRICE_CHANGED' || payload?.code === 'QUOTE_EXPIRED')) {
        await getPrice(totalPence);
        return;
      }
      if (res.status === 409 && payload?.code === 'CLOSED') {
        setView({ kind: 'closed', message: typeof payload.error === 'string' ? payload.error : `Please call us on ${PHONE}.` });
        return;
      }
      setError(typeof payload?.error === 'string' ? payload.error : 'We could not start the payment. Please try again.');
    } catch {
      busy.current = false;
      setPaying(false);
      setError('Network error. Please try again.');
    }
  }

  return (
    <VStack gap={5} w="100%">
      <style>{`
        @keyframes tr-tyre-spin { to { transform: rotate(360deg); } }
        @keyframes tr-step-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
        @keyframes tr-pulse { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
        @media (prefers-reduced-motion: reduce) {
          .tr-tyre, .tr-pulse { animation: none !important; }
        }
      `}</style>

      {view.kind === 'ready' && (
        <VStack gap={4} w="100%">
          <Text color="#FAFAFA" fontSize="lg" fontWeight="600">Get your price</Text>
          <Text color="#A1A1AA" fontSize="sm">
            See your price now and book straight away. No need to wait for a call.
          </Text>
          {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
          <PrimaryButton onClick={() => { void getPrice(); }}>Get price</PrimaryButton>
          <CallLine />
        </VStack>
      )}

      {view.kind === 'working' && (
        <VStack gap={6} w="100%" aria-live="polite">
          <SpinningTyre />
          <VStack gap={3} w="100%" align="stretch">
            {WORKING_STEPS.map((label, index) => (
              <WorkingStep key={label} label={label} done={index < stepsDone} active={index === stepsDone} />
            ))}
          </VStack>
        </VStack>
      )}

      {(view.kind === 'priced' || view.kind === 'awaiting') && (
        <PriceCard
          price={view.price}
          notice={view.notice}
          error={error}
          paying={paying}
          onPay={() => { void pay(view.price.totalPence); }}
        />
      )}

      {view.kind === 'manual' && (
        <Message
          title="We'll call you with your price"
          detail="Our team has been told and will call you shortly with your price."
        />
      )}
      {view.kind === 'paid' && (
        <Message title="Booking confirmed" detail="Your payment has been received. We'll keep you updated." tick />
      )}
      {view.kind === 'booked' && (
        <Message title="Booking confirmed" detail="Our team has your booking. If you need anything, call us." tick />
      )}
      {view.kind === 'pay_on_site' && (
        <Message title="Booking confirmed" detail="Please pay the fitter when they arrive." tick />
      )}
      {view.kind === 'closed' && <Message title="Please call us" detail={view.message} />}
    </VStack>
  );
}

function PrimaryButton({ children, onClick, loading = false }: { children: React.ReactNode; onClick: () => void; loading?: boolean }) {
  return (
    <Button
      w="100%"
      h="56px"
      bg="#F97316"
      color="#09090B"
      fontSize="16px"
      fontWeight="700"
      borderRadius="12px"
      _hover={{ bg: '#EA580C' }}
      onClick={onClick}
      loading={loading}
      disabled={loading}
    >
      {children}
    </Button>
  );
}

function CallLine() {
  return (
    <Text color="#71717A" fontSize="xs">
      Prefer to talk? Call <Link href="tel:03330152519" color="#F97316">{PHONE}</Link>
    </Text>
  );
}

function SpinningTyre() {
  return (
    <Box position="relative" w="112px" h="112px" aria-hidden="true">
      <Box
        className="tr-tyre"
        position="absolute"
        inset="0"
        borderRadius="full"
        bg="#18181B"
        border="10px dashed #3F3F46"
        style={{ animation: 'tr-tyre-spin 1.1s linear infinite' }}
      >
        <Box position="absolute" inset="18px" borderRadius="full" bg="#27272A" border="3px solid #F97316">
          <Box position="absolute" top="50%" left="50%" w="14px" h="14px" ml="-7px" mt="-7px" borderRadius="full" bg="#F97316" />
          <Box position="absolute" top="6px" left="50%" w="4px" h="12px" ml="-2px" borderRadius="2px" bg="#F97316" />
        </Box>
      </Box>
    </Box>
  );
}

function WorkingStep({ label, done, active }: { label: string; done: boolean; active: boolean }) {
  return (
    <Box
      display="flex"
      alignItems="center"
      gap={3}
      px={4}
      py={3}
      borderRadius="10px"
      bg={done || active ? '#18181B' : 'transparent'}
      style={{ animation: 'tr-step-in .35s ease-out both' }}
    >
      <Box
        flexShrink={0}
        w="22px"
        h="22px"
        borderRadius="full"
        display="flex"
        alignItems="center"
        justifyContent="center"
        bg={done ? '#22C55E' : 'transparent'}
        border={done ? 'none' : `2px solid ${active ? '#F97316' : '#3F3F46'}`}
      >
        {done ? (
          <Box w="6px" h="11px" borderRight="2.5px solid #09090B" borderBottom="2.5px solid #09090B" transform="rotate(45deg)" mt="-2px" />
        ) : active ? (
          <Box className="tr-pulse" w="8px" h="8px" borderRadius="full" bg="#F97316" style={{ animation: 'tr-pulse 1s ease-in-out infinite' }} />
        ) : null}
      </Box>
      <Text color={done ? '#FAFAFA' : active ? '#FAFAFA' : '#71717A'} fontSize="sm" fontWeight={active ? '600' : '500'} textAlign="left">
        {label}{active ? '…' : ''}
      </Text>
    </Box>
  );
}

function PriceCard({ price, notice, error, paying, onPay }: {
  price: CustomerPrice;
  notice: string | null;
  error: string;
  paying: boolean;
  onPay: () => void;
}) {
  const when = price.bookingType === 'scheduled' && price.scheduledAt
    ? `Booked for ${new Date(price.scheduledAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}`
    : price.etaMinutes != null && price.etaMinutes > 0
    ? `Nearest fitter about ${price.etaMinutes} min away`
    : null;
  return (
    <VStack gap={4} w="100%" style={{ animation: 'tr-step-in .4s ease-out both' }}>
      <Text color="#FAFAFA" fontSize="lg" fontWeight="600">Your price</Text>
      {notice ? <Text color="#FBBF24" fontSize="sm">{notice}</Text> : null}
      <Box w="100%" bg="#18181B" border="1px solid #27272A" borderRadius="14px" p={5} textAlign="left">
        {price.tyres.map((tyre) => (
          <Text key={`${tyre.size}-${tyre.brand ?? ''}`} color="#FAFAFA" fontSize="sm" fontWeight="600" mb={1}>
            {tyre.quantity} × {tyre.size}{tyre.brand ? ` · ${tyre.brand}` : ''}
          </Text>
        ))}
        <VStack gap={2} align="stretch" mt={price.tyres.length > 0 ? 3 : 0}>
          {price.lines.map((line, index) => (
            <Box key={`${line.label}-${index}`} display="flex" justifyContent="space-between" gap={3}>
              <Text color="#A1A1AA" fontSize="sm">{line.label}</Text>
              <Text color="#A1A1AA" fontSize="sm" flexShrink={0}>{pounds(line.amount)}</Text>
            </Box>
          ))}
        </VStack>
        <Box h="1px" bg="#27272A" my={4} />
        <Box display="flex" justifyContent="space-between" alignItems="baseline">
          <Text color="#FAFAFA" fontSize="sm" fontWeight="600">Total{price.vatAmount > 0 ? ' (inc. VAT)' : ''}</Text>
          <Text color="#F97316" fontSize="28px" fontWeight="700">{pounds(price.total)}</Text>
        </Box>
        {when ? <Text color="#A1A1AA" fontSize="xs" mt={3}>{when}</Text> : null}
      </Box>
      {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
      <PrimaryButton onClick={onPay} loading={paying}>Pay {pounds(price.total)} securely</PrimaryButton>
      <Text color="#71717A" fontSize="xs">
        Card payment by Stripe.{price.expiresAt ? ' This price is held for 15 minutes.' : ''}
      </Text>
      <CallLine />
    </VStack>
  );
}

function Message({ title, detail, tick = false }: { title: string; detail: string; tick?: boolean }) {
  return (
    <VStack gap={4}>
      {tick ? (
        <Box aria-hidden="true" w="56px" h="56px" borderRadius="full" border="2px solid #22C55E" display="flex" alignItems="center" justifyContent="center">
          <Box w="16px" h="28px" borderRight="4px solid #22C55E" borderBottom="4px solid #22C55E" transform="rotate(45deg)" mt="-6px" />
        </Box>
      ) : null}
      <Text color="#FAFAFA" fontSize="lg" fontWeight="600">{title}</Text>
      <Text color="#A1A1AA" fontSize="sm">{detail}</Text>
      {tick ? null : <CallLine />}
    </VStack>
  );
}
