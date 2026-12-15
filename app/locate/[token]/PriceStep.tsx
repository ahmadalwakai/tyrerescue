'use client';

import { useEffect, useRef, useState } from 'react';
import { Box, Button, Link, Text, VStack } from '@chakra-ui/react';
import {
  BookingReference,
  CreateAccountCard,
  InvoiceButton,
  customerTrackingHref,
  type CustomerBookingAccess,
} from '@/components/booking/CustomerBookingExtras';
import { SuccessTick, type JourneyStage } from './Journey';
import {
  CallingScene,
  ConfirmedStamp,
  PriceScene,
  PriceSceneStyles,
  StageProgress,
  StepTimeline,
  type PriceAct,
  type TimelineStep,
} from './PriceScenes';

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

/** The booking made from the quote: its reference and its own access token. */
type Booking = CustomerBookingAccess | null;

/** Where the page starts, from the server. */
export type PriceStart =
  | { state: 'offer'; price: CustomerPrice | null }
  /** Staff are confirming the price; `overdue`: the page says we will call. */
  | { state: 'confirming'; overdue: boolean }
  | { state: 'manual' }
  | { state: 'awaiting_payment'; price: CustomerPrice; booking: Booking }
  | { state: 'paid'; booking: Booking }
  | { state: 'booked'; booking: Booking }
  | { state: 'pay_on_site'; booking: Booking };

type View =
  | { kind: 'ready' }
  | { kind: 'working' }
  | { kind: 'confirming'; overdue: boolean }
  /** `popup`: it has just been confirmed while the customer waited. */
  | { kind: 'priced'; price: CustomerPrice; notice: string | null; popup?: boolean }
  | { kind: 'awaiting'; price: CustomerPrice; notice: string | null }
  | { kind: 'manual' }
  | { kind: 'paid'; booking: Booking }
  | { kind: 'booked'; booking: Booking }
  | { kind: 'pay_on_site'; booking: Booking }
  | { kind: 'closed'; message: string };

/** Where the progress bar stands for each view. */
function stageOf(view: View): JourneyStage {
  switch (view.kind) {
    case 'priced':
    case 'awaiting': return 'pay';
    case 'paid':
    case 'booked':
    case 'pay_on_site': return 'done';
    default: return 'price';
  }
}

/** Each stage's scene shows this long, so the customer can follow what happens. */
const STEP_EVERY_MS = 1400;
/** The animation runs at least this long, so it reads as work and not a flash. */
const MIN_WORKING_MS = STEP_EVERY_MS * 3;
// The first two steps are ticked on a timer, before the answer is known, so
// their ticked wording claims nothing the answer could undo.
const WORKING_STEPS: TimelineStep[] = [
  { active: 'Checking tyres in stock', done: 'Tyres checked' },
  { active: 'Finding your nearest fitter', done: 'Fitters near you checked' },
  { active: 'Working out your price', done: 'Price worked out' },
];
/** While staff confirm, a price was worked out, so a fitter was found for it. */
const CONFIRM_STEPS: TimelineStep[] = [
  WORKING_STEPS[0],
  { active: 'Finding your nearest fitter', done: 'Nearest fitter found' },
  WORKING_STEPS[2],
  { active: 'Our team is confirming your price', done: 'Confirmed by our team' },
];
const WORKING_ACTS: PriceAct[] = ['stock', 'fitter', 'price'];
/** How often a waiting page asks whether its price is confirmed. */
const CONFIRM_POLL_MS = 4000;
const OVERDUE_POLL_MS = 10_000;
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

/** The booking's reference and access token as the server sent them, or null. */
export function readBooking(value: unknown): Booking {
  const booking = asRecord(value);
  const refNumber = typeof booking?.refNumber === 'string' ? booking.refNumber.trim() : '';
  const accessToken = typeof booking?.accessToken === 'string' ? booking.accessToken.trim() : '';
  return refNumber && accessToken ? { refNumber, accessToken, invoiceAvailable: booking?.invoiceAvailable === true } : null;
}

export function readPriceStart(value: unknown): PriceStart | null {
  const step = asRecord(value);
  switch (step?.state) {
    case 'offer': return { state: 'offer', price: readCustomerPrice(step.price) };
    case 'awaiting_payment': {
      const price = readCustomerPrice(step.price);
      return price ? { state: 'awaiting_payment', price, booking: readBooking(step.booking) } : null;
    }
    case 'manual': return { state: 'manual' };
    case 'confirming': return { state: 'confirming', overdue: step.overdue === true };
    case 'paid': return { state: 'paid', booking: readBooking(step.booking) };
    case 'booked': return { state: 'booked', booking: readBooking(step.booking) };
    case 'pay_on_site': return { state: 'pay_on_site', booking: readBooking(step.booking) };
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
    case 'confirming': return { kind: 'confirming', overdue: start.overdue };
    case 'paid': return { kind: 'paid', booking: start.booking };
    case 'booked': return { kind: 'booked', booking: start.booking };
    case 'pay_on_site': return { kind: 'pay_on_site', booking: start.booking };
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
  /** Tells the page where the progress bar stands, and the booking's reference once there is one. */
  onStageChange?: (stage: JourneyStage, refNumber: string | null) => void;
}

export function PriceStep({ token, start, paymentCancelled, onStageChange }: PriceStepProps) {
  const [view, setView] = useState<View>(() => startView(start, paymentCancelled));
  const [stepsDone, setStepsDone] = useState(0);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const knownRef = useRef<string | null>('booking' in start ? start.booking?.refNumber ?? null : null);
  const autoAsked = useRef(false);

  useEffect(() => {
    const booking = view.kind === 'paid' || view.kind === 'booked' || view.kind === 'pay_on_site' ? view.booking : null;
    if (booking) knownRef.current = booking.refNumber;
    onStageChange?.(stageOf(view), knownRef.current);
  }, [view, onStageChange]);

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

  // The price is worked out straight away: no "Get price" tap.
  useEffect(() => {
    if (view.kind !== 'ready' || autoAsked.current) return;
    autoAsked.current = true;
    void getPrice();
    // getPrice reads only refs and setters; asked once per page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.kind]);

  // While staff confirm the price: ask every few seconds, and show it as soon
  // as it is confirmed.
  const confirming = view.kind === 'confirming';
  const overdue = view.kind === 'confirming' && view.overdue;
  useEffect(() => {
    if (!confirming) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // One question at a time: coming back to the page while one is on its way
    // must not start a second round of questions.
    let asking = false;
    const check = async () => {
      if (stopped || asking) return;
      asking = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try {
        const res = await fetch(`/api/location-share/${token}/quote`, { cache: 'no-store' });
        const payload = asRecord(await res.json().catch(() => null));
        const next = res.ok ? readPriceStart(payload?.priceStep) : null;
        if (stopped) return;
        if (next?.state === 'offer' && next.price) {
          if (typeof navigator !== 'undefined') navigator.vibrate?.(200);
          setView({ kind: 'priced', price: next.price, notice: null, popup: true });
          return;
        }
        if (next?.state === 'offer') {
          // The price was put aside (the quote changed): ask for it again.
          stopped = true;
          void getPrice();
          return;
        }
        if (next && next.state !== 'confirming') { setView(viewFor(next, null)); return; }
        if (next?.state === 'confirming' && next.overdue !== overdue) { setView({ kind: 'confirming', overdue: next.overdue }); return; }
        // Unknown, or answered with nothing: the link has closed.
        if (res.status === 404 || (res.ok && !next)) { setView({ kind: 'closed', message: `Please call us on ${PHONE}.` }); return; }
      } catch {
        // Offline for a moment: ask again on the next round.
      } finally {
        asking = false;
      }
      if (!stopped) timer = setTimeout(() => { void check(); }, overdue ? OVERDUE_POLL_MS : CONFIRM_POLL_MS);
    };
    timer = setTimeout(() => { void check(); }, overdue ? OVERDUE_POLL_MS : CONFIRM_POLL_MS);
    // Back on the page after a while: ask at once.
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || stopped || asking) return;
      void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // getPrice reads only refs and setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirming, overdue, token]);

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
      } else if (res.ok && payload?.priced === false && payload.reason === 'confirming') {
        next = { kind: 'confirming', overdue: payload.overdue === true };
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
    // "Price worked out" is ticked only when there is one (or one waiting for
    // our team); otherwise the page moves straight on.
    if (next.kind !== 'ready' && next.kind !== 'manual' && next.kind !== 'closed') {
      setStepsDone(WORKING_STEPS.length);
      await wait(450);
    }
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
      const booking = readBooking(payload?.booking);
      if (res.ok && payload?.state === 'paid') { setView({ kind: 'paid', booking }); return; }
      if (res.ok && payload?.state === 'booked') { setView({ kind: 'booked', booking }); return; }
      if (res.ok && payload?.state === 'pay_on_site') { setView({ kind: 'pay_on_site', booking }); return; }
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
      <PriceSceneStyles />
      {view.kind === 'ready' && (
        <VStack gap={4} w="100%" className="tr-stage">
          <Text color="#FAFAFA" fontSize="lg" fontWeight="600">Get your price</Text>
          {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
          <PrimaryButton onClick={() => { void getPrice(); }} loading={!error}>{error ? 'Try again' : 'Get price'}</PrimaryButton>
          <CallLine />
        </VStack>
      )}

      {(view.kind === 'working' || (view.kind === 'confirming' && !view.overdue)) && (
        <VStack gap={4} w="100%" aria-live="polite" className="tr-stage">
          <PriceScene act={view.kind === 'confirming' ? 'team' : WORKING_ACTS[Math.min(stepsDone, WORKING_ACTS.length - 1)]} />
          <StageProgress
            total={view.kind === 'confirming' ? CONFIRM_STEPS.length : WORKING_STEPS.length}
            done={view.kind === 'confirming' ? WORKING_STEPS.length : stepsDone}
            waiting={view.kind === 'confirming'}
            stepMs={STEP_EVERY_MS}
          />
          <Box w="100%" pt={1}>
            <StepTimeline
              steps={view.kind === 'confirming' ? CONFIRM_STEPS : WORKING_STEPS}
              done={view.kind === 'confirming' ? WORKING_STEPS.length : stepsDone}
            />
          </Box>
          {view.kind === 'confirming' ? (
            <>
              <Text color="#A1A1AA" fontSize="sm">
                This usually takes a minute or two. Keep this page open and your price will appear here.
                If you close it, we&apos;ll text your price to you.
              </Text>
              <CallLine />
            </>
          ) : null}
        </VStack>
      )}

      {view.kind === 'confirming' && view.overdue && (
        <VStack gap={4} w="100%" className="tr-stage">
          <CallingScene />
          <Text color="#FAFAFA" fontSize="lg" fontWeight="600">We&apos;ll call you with your price</Text>
          <Text color="#A1A1AA" fontSize="sm">
            Our team will call you shortly. If your price is confirmed first, it will appear here, or by text if you close this page.
          </Text>
          <Link
            href="tel:03330152519"
            w="100%"
            h="56px"
            display="flex"
            alignItems="center"
            justifyContent="center"
            borderRadius="12px"
            bg="#F97316"
            color="#09090B"
            fontWeight="700"
            _hover={{ bg: '#EA580C', textDecoration: 'none' }}
          >
            Call us now: {PHONE}
          </Link>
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

      {view.kind === 'priced' && view.popup && (
        <PricePopup
          price={view.price}
          error={error}
          paying={paying}
          onPay={() => { void pay(view.price.totalPence); }}
          onClose={() => setView({ ...view, popup: false })}
        />
      )}

      {view.kind === 'manual' && (
        <Message
          title="We'll call you with your price"
          detail="Our team has been told and will call you shortly with your price."
          calling
        />
      )}
      {view.kind === 'paid' && (
        <Booked
          detail="Your payment has been received. We'll keep you updated."
          booking={view.booking}
        />
      )}
      {view.kind === 'booked' && (
        <Booked detail="Our team has your booking. If you need anything, call us." booking={view.booking} />
      )}
      {view.kind === 'pay_on_site' && (
        <Booked detail="Please pay the fitter when they arrive." booking={view.booking} />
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
    <VStack gap={4} w="100%" className="tr-stage">
      <Box display="flex" alignItems="center" justifyContent="center" gap={2}>
        <SuccessTick size={30} burst={false} />
        <Text color="#FAFAFA" fontSize="lg" fontWeight="600">Your price is ready</Text>
      </Box>
      {notice ? <Text color="#FBBF24" fontSize="sm">{notice}</Text> : null}
      {/* The total only, as the owner asked: no line-by-line breakdown. */}
      <Box w="100%" bg="#18181B" border="1px solid #27272A" borderRadius="14px" p={6} textAlign="center">
        <Text color="#A1A1AA" fontSize="sm" fontWeight="600">Total{price.vatAmount > 0 ? ' (inc. VAT)' : ''}</Text>
        <Text color="#F97316" fontSize="40px" fontWeight="700" lineHeight="1.1" mt={1} aria-label={pounds(price.total)}>
          <CountUp to={price.total} />
        </Text>
        {when ? <Text color="#A1A1AA" fontSize="xs" mt={3}>{when}</Text> : null}
      </Box>
      {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
      <PrimaryButton onClick={onPay} loading={paying}>Pay {pounds(price.total)} securely</PrimaryButton>
      <Text color="#71717A" fontSize="xs">
        Card payment by Stripe.{heldFor(price.expiresAt)}
      </Text>
      <CallLine />
    </VStack>
  );
}

/** How long the price can still be paid as shown, in whole minutes. */
function heldFor(expiresAt: string | null): string {
  if (!expiresAt) return '';
  const minutes = Math.round((Date.parse(expiresAt) - Date.now()) / 60_000);
  return Number.isFinite(minutes) && minutes >= 1 ? ` This price is held for ${minutes} minute${minutes === 1 ? '' : 's'}.` : '';
}

/** The price staff have just confirmed, over the page, with the pay button. */
function PricePopup({ price, error, paying, onPay, onClose }: {
  price: CustomerPrice;
  error: string;
  paying: boolean;
  onPay: () => void;
  onClose: () => void;
}) {
  return (
    <Box
      position="fixed"
      inset={0}
      zIndex={1400}
      bg="rgba(9, 9, 11, 0.82)"
      display="flex"
      alignItems="center"
      justifyContent="center"
      px={4}
      role="dialog"
      aria-modal="true"
      aria-label="Your price is ready"
      onClick={onClose}
      className="tr-anim"
      style={{ animation: 'tr-fade-in .25s ease-out both' }}
    >
      <Box
        w="100%"
        maxW="400px"
        bg="#111113"
        border="1px solid #3F3F46"
        borderRadius="18px"
        p={6}
        position="relative"
        onClick={(event) => event.stopPropagation()}
        className="tr-anim"
        style={{ animation: 'tr-pop-in .35s cubic-bezier(.2,.9,.3,1.2) both' }}
      >
        <Button
          position="absolute"
          top={2}
          right={2}
          size="sm"
          variant="ghost"
          color="#A1A1AA"
          aria-label="Close"
          onClick={onClose}
        >
          ✕
        </Button>
        <VStack gap={4} w="100%" textAlign="center">
          <Box pt={2}>
            <ConfirmedStamp />
          </Box>
          <Text color="#FAFAFA" fontSize="xl" fontWeight="700">Your price is ready</Text>
          <Text color="#F97316" fontSize="44px" fontWeight="700" lineHeight="1.1" aria-label={pounds(price.total)}>
            <CountUp to={price.total} />
          </Text>
          {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
          <PrimaryButton onClick={onPay} loading={paying}>Pay {pounds(price.total)} securely</PrimaryButton>
          <Text color="#71717A" fontSize="xs">Card payment by Stripe.{heldFor(price.expiresAt)}</Text>
        </VStack>
      </Box>
    </Box>
  );
}

function Message({ title, detail, calling = false }: { title: string; detail: string; calling?: boolean }) {
  return (
    <VStack gap={4} className="tr-stage">
      {calling ? <CallingScene /> : null}
      <Text color="#FAFAFA" fontSize="lg" fontWeight="600">{title}</Text>
      <Text color="#A1A1AA" fontSize="sm">{detail}</Text>
      <CallLine />
    </VStack>
  );
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/** The total counting up from zero, once; the final amount straight away for "reduce motion". */
function CountUp({ to }: { to: number }) {
  const [reduced] = useState(prefersReducedMotion);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (reduced) return;
    const duration = 700;
    const began = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - began) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setShown(t >= 1 ? to : Math.round(to * eased * 100) / 100);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [to, reduced]);
  return <span aria-hidden="true">{pounds(reduced ? to : shown)}</span>;
}

/**
 * The booking is made: a big tick, its number to copy, the invoice (once
 * paid), tracking, and a one-tap account.
 */
function Booked({ detail, booking }: { detail: string; booking: Booking }) {
  return (
    <VStack gap={5} w="100%" className="tr-stage">
      <SuccessTick size={96} />
      <VStack gap={1}>
        <Text color="#FAFAFA" fontSize="xl" fontWeight="700">Booking confirmed</Text>
        <Text color="#A1A1AA" fontSize="sm">{detail}</Text>
      </VStack>
      {booking ? (
        <>
          <BookingReference refNumber={booking.refNumber} />
          {booking.invoiceAvailable ? <InvoiceButton booking={booking} /> : null}
          <Link
            href={customerTrackingHref(booking)}
            w="100%"
            h="52px"
            display="flex"
            alignItems="center"
            justifyContent="center"
            borderRadius="12px"
            bg="#F97316"
            color="#09090B"
            fontWeight="700"
            _hover={{ bg: '#EA580C', textDecoration: 'none' }}
          >
            Track your booking
          </Link>
          <CreateAccountCard booking={booking} />
        </>
      ) : (
        <CallLine />
      )}
    </VStack>
  );
}
