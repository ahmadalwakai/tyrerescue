'use client';

import { useEffect, useRef, useState } from 'react';
import { Box, Button, Input, Link, Text, VStack } from '@chakra-ui/react';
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

/**
 * How a discount request ended, beside the price it was about: `price`, a
 * price was sent (`toPence`, the same as `fromPence` when it stayed); `call`,
 * we will call; `within_budget`, the price already met the budget.
 */
export interface DiscountAnswer {
  fromPence: number;
  toPence: number | null;
  outcome: 'price' | 'call' | 'within_budget';
}

/** Where the page starts, from the server. */
export type PriceStart =
  /**
   * `canAskDiscount`: ask "Are you happy with this price?" (once, for a price
   * that was confirmed). `discount`: how a discount request on it ended.
   */
  | { state: 'offer'; price: CustomerPrice | null; canAskDiscount: boolean; discount: DiscountAnswer | null }
  /** The price is being finalised; `overdue`: the page says we will call. */
  | { state: 'confirming'; overdue: boolean }
  /**
   * The customer asked for a discount and it is being checked. `price`: the
   * price shown before, still payable. `overdue`: the page says we will call.
   */
  | { state: 'discount'; price: CustomerPrice | null; budgetPence: number; overdue: boolean }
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
  | { kind: 'priced'; price: CustomerPrice; notice: string | null; popup?: boolean; canAskDiscount: boolean; discount: DiscountAnswer | null }
  /** "No" to the price: a moment, then the budget question. */
  | { kind: 'budget'; price: CustomerPrice; phase: 'moment' | 'form' }
  | { kind: 'discount'; price: CustomerPrice | null; budgetPence: number; overdue: boolean }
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
/** While the price is finalised, it was worked out, so a fitter was found for it. */
const CONFIRM_STEPS: TimelineStep[] = [
  WORKING_STEPS[0],
  { active: 'Finding your nearest fitter', done: 'Nearest fitter found' },
  WORKING_STEPS[2],
  { active: 'Finalising your price', done: 'Price confirmed' },
];
/** A discount request: the budget is in, the discount is being checked. */
const DISCOUNT_STEPS: TimelineStep[] = [
  { active: 'Sending your budget', done: 'Budget received' },
  { active: 'Checking for a discount', done: 'Discount checked' },
];
const WORKING_ACTS: PriceAct[] = ['stock', 'fitter', 'price'];
/** "No" to the price shows "One moment" this long before asking the budget. */
const BUDGET_MOMENT_MS = 1300;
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

/** A discount request's answer as the server sent it, or null. */
export function readDiscountAnswer(value: unknown): DiscountAnswer | null {
  const answer = asRecord(value);
  const fromPence = numberOrNull(answer?.fromPence);
  const outcome = answer?.outcome;
  if (fromPence == null || (outcome !== 'price' && outcome !== 'call' && outcome !== 'within_budget')) return null;
  const toPence = numberOrNull(answer?.toPence);
  if (outcome === 'price' && toPence == null) return null;
  return { fromPence, toPence: outcome === 'price' ? toPence : null, outcome };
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
    case 'offer': return {
      state: 'offer',
      price: readCustomerPrice(step.price),
      canAskDiscount: step.canAskDiscount === true,
      discount: readDiscountAnswer(step.discount),
    };
    case 'discount': {
      const budgetPence = numberOrNull(step.budgetPence);
      return budgetPence != null && budgetPence > 0
        ? { state: 'discount', price: readCustomerPrice(step.price), budgetPence, overdue: step.overdue === true }
        : null;
    }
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
    case 'offer': return start.price
      ? { kind: 'priced', price: start.price, notice, canAskDiscount: start.canAskDiscount, discount: start.discount }
      : { kind: 'ready' };
    case 'discount': return { kind: 'discount', price: start.price, budgetPence: start.budgetPence, overdue: start.overdue };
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

/**
 * A budget as typed ("90", "£90.50", "1,200", or "45,50" where the phone's
 * decimal key is a comma), in pence, or null if it is not one.
 */
export function parseBudget(text: string): number | null {
  const raw = text.replace(/[£\s]/g, '');
  const comma = raw.lastIndexOf(',');
  // A comma with one or two digits after it, and no point after it, is the decimal mark.
  const cleaned = comma > raw.lastIndexOf('.') && /,\d{1,2}$/.test(raw)
    ? `${raw.slice(0, comma).replace(/[.,]/g, '')}.${raw.slice(comma + 1)}`
    : raw.replace(/,/g, '');
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(cleaned)) return null;
  const pence = Math.round(Number(cleaned) * 100);
  return Number.isSafeInteger(pence) && pence >= 100 ? pence : null;
}

/** What the page says beside a price a discount request was about. */
function discountNote(discount: DiscountAnswer | null): { text: string; good: boolean } | null {
  if (!discount) return null;
  switch (discount.outcome) {
    case 'price':
      return discount.toPence != null && discount.toPence < discount.fromPence
        ? { text: `You save ${pounds((discount.fromPence - discount.toPence) / 100)}.`, good: true }
        : { text: 'This is our best price for this job.', good: false };
    case 'within_budget':
      return { text: 'Good news: this price is already within your budget.', good: true };
    case 'call':
      return { text: 'We\'ll call you shortly about a discount. You can still book at this price now.', good: false };
  }
}

/** The price before a discount, when one was taken off. */
function priceBefore(discount: DiscountAnswer | null): number | null {
  return discount?.outcome === 'price' && discount.toPence != null && discount.toPence < discount.fromPence
    ? discount.fromPence
    : null;
}

/** What one check on a waiting page found. */
type CheckResult = 'changed' | 'same' | 'failed';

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
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState('');
  const busy = useRef(false);
  /** Checks a waiting page's price at once (the Refresh button). */
  const checkNow = useRef<(() => Promise<CheckResult>) | null>(null);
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

  // "No" to the price: a moment, then the budget question.
  const budgetMoment = view.kind === 'budget' && view.phase === 'moment';
  useEffect(() => {
    if (!budgetMoment) return;
    const timer = setTimeout(() => {
      setView((current) => (current.kind === 'budget' ? { ...current, phase: 'form' } : current));
    }, BUDGET_MOMENT_MS);
    return () => clearTimeout(timer);
  }, [budgetMoment]);

  // While the price is finalised, or a discount checked: ask every few
  // seconds, and show the answer as soon as it is there.
  const waitingFor = view.kind === 'confirming' || view.kind === 'discount' ? view.kind : null;
  const overdue = (view.kind === 'confirming' || view.kind === 'discount') && view.overdue;
  useEffect(() => {
    if (!waitingFor) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // One question at a time: coming back to the page while one is on its way
    // must not start a second round of questions.
    let asking = false;
    const check = async (): Promise<CheckResult> => {
      if (stopped || asking) return 'same';
      asking = true;
      if (timer) { clearTimeout(timer); timer = null; }
      let result: CheckResult = 'same';
      try {
        const res = await fetch(`/api/location-share/${token}/quote`, { cache: 'no-store' });
        const payload = asRecord(await res.json().catch(() => null));
        const next = res.ok ? readPriceStart(payload?.priceStep) : null;
        if (stopped) return 'same';
        if (next?.state === 'offer' && next.price) {
          if (typeof navigator !== 'undefined') navigator.vibrate?.(200);
          setView({
            kind: 'priced', price: next.price, notice: null, popup: true,
            canAskDiscount: next.canAskDiscount, discount: next.discount,
          });
          return 'changed';
        }
        if (next?.state === 'offer') {
          // The price was put aside (the quote changed): ask for it again,
          // unless a payment is on its way; that moves the page on by itself.
          if (busy.current) return 'same';
          stopped = true;
          void getPrice();
          return 'changed';
        }
        if (next && next.state !== 'confirming' && next.state !== 'discount') { setView(viewFor(next, null)); return 'changed'; }
        if (next && (next.state !== waitingFor || next.overdue !== overdue)) { setView(viewFor(next, null)); return 'changed'; }
        // Unknown, or answered with nothing: the link has closed.
        if (res.status === 404 || (res.ok && !next)) { setView({ kind: 'closed', message: `Please call us on ${PHONE}.` }); return 'changed'; }
        if (!res.ok) result = 'failed';
      } catch {
        // Offline for a moment: ask again on the next round.
        result = 'failed';
      } finally {
        asking = false;
      }
      if (!stopped) timer = setTimeout(() => { void check(); }, overdue ? OVERDUE_POLL_MS : CONFIRM_POLL_MS);
      return result;
    };
    checkNow.current = check;
    timer = setTimeout(() => { void check(); }, overdue ? OVERDUE_POLL_MS : CONFIRM_POLL_MS);
    // Back on the page after a while: ask at once.
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || stopped || asking) return;
      void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      if (checkNow.current === check) checkNow.current = null;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // getPrice reads only refs and setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingFor, overdue, token]);

  /**
   * "Refresh price": checks at once. If the page cannot reach us, the browser
   * loads it again, which asks afresh.
   */
  async function refreshPrice() {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshNote('');
    const started = Date.now();
    const result = checkNow.current ? await checkNow.current() : 'failed';
    // Long enough to see the tap did something.
    const left = 700 - (Date.now() - started);
    if (left > 0) await wait(left);
    if (result === 'failed') {
      window.location.reload();
      return;
    }
    setRefreshing(false);
    if (result === 'same') {
      setRefreshNote('Still checking. Your price will appear here as soon as it is ready.');
      setTimeout(() => setRefreshNote(''), 6000);
    }
  }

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
        next = {
          kind: 'priced', price, notice: shownBefore == null ? null : updatedNotice(shownBefore, price.totalPence),
          canAskDiscount: payload.canAskDiscount === true, discount: readDiscountAnswer(payload.discount),
        };
      } else if (res.ok && payload?.priced === false && payload.reason === 'discount'
        && typeof payload.budgetPence === 'number' && payload.budgetPence > 0) {
        next = { kind: 'discount', price: readCustomerPrice(payload.price), budgetPence: payload.budgetPence, overdue: payload.overdue === true };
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

  /** Where the page stands now, from the server: after a refusal that means it moved on. */
  async function showLatest() {
    try {
      const res = await fetch(`/api/location-share/${token}/quote`, { cache: 'no-store' });
      const next = res.ok ? readPriceStart(asRecord(await res.json().catch(() => null))?.priceStep) : null;
      if (next?.state === 'offer' && !next.price) { await getPrice(); return; }
      setView(next ? viewFor(next, null) : { kind: 'closed', message: `Please call us on ${PHONE}.` });
    } catch {
      setView({ kind: 'closed', message: `Please call us on ${PHONE}.` });
    }
  }

  /**
   * The customer's budget for a discount on `price`. Returns what to tell them
   * when it could not be sent; otherwise the page moves on by itself.
   */
  async function sendBudget(price: CustomerPrice, budgetPence: number): Promise<string | null> {
    if (budgetPence >= price.totalPence) {
      // Already within the budget: nothing to ask, and the request is not used up.
      setView({
        kind: 'priced', price, notice: null, canAskDiscount: false,
        discount: { fromPence: price.totalPence, toPence: null, outcome: 'within_budget' },
      });
      return null;
    }
    if (busy.current) return null;
    busy.current = true;
    try {
      const res = await fetch(`/api/location-share/${token}/discount`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ budgetPence, totalPence: price.totalPence }),
      });
      const payload = asRecord(await res.json().catch(() => null));
      busy.current = false;
      if (res.ok && payload?.pending === true) {
        setView({ kind: 'discount', price, budgetPence, overdue: false });
        return null;
      }
      if (res.ok && payload?.withinBudget === true) {
        setView({
          kind: 'priced', price, notice: null, canAskDiscount: false,
          discount: { fromPence: price.totalPence, toPence: null, outcome: 'within_budget' },
        });
        return null;
      }
      if (res.status === 409 && (payload?.code === 'PRICE_CHANGED' || payload?.code === 'QUOTE_EXPIRED')) {
        await getPrice(price.totalPence);
        return null;
      }
      if (res.status === 409) {
        // Asked already, booked, or no longer open: show where it stands.
        await showLatest();
        return null;
      }
      return typeof payload?.error === 'string' ? payload.error : 'We could not send your budget. Please try again.';
    } catch {
      busy.current = false;
      return 'Network error. Please try again.';
    }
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
          <PriceScene act={view.kind === 'confirming' ? 'final' : WORKING_ACTS[Math.min(stepsDone, WORKING_ACTS.length - 1)]} />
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
              <RefreshButton refreshing={refreshing} note={refreshNote} onRefresh={() => { void refreshPrice(); }} />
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
            We&apos;ll call you shortly. If your price is ready first, it will appear here, or by text if you close this page.
          </Text>
          <CallNowButton />
          <RefreshButton refreshing={refreshing} note={refreshNote} onRefresh={() => { void refreshPrice(); }} />
        </VStack>
      )}

      {view.kind === 'budget' && view.phase === 'moment' && (
        <VStack gap={4} w="100%" py={6} className="tr-stage" aria-live="polite">
          <Box
            w="46px"
            h="46px"
            borderRadius="full"
            border="3px solid #27272A"
            borderTopColor="#F97316"
            className="tr-anim"
            style={{ animation: 'tr-spin .8s linear infinite' }}
            aria-hidden="true"
          />
          <Text color="#FAFAFA" fontSize="lg" fontWeight="600">One moment…</Text>
        </VStack>
      )}

      {view.kind === 'budget' && view.phase === 'form' && (
        <BudgetForm
          price={view.price}
          onSend={(budgetPence) => sendBudget(view.price, budgetPence)}
          onBack={() => setView({ kind: 'priced', price: view.price, notice: null, canAskDiscount: true, discount: null })}
        />
      )}

      {view.kind === 'discount' && !view.overdue && (
        <VStack gap={4} w="100%" aria-live="polite" className="tr-stage">
          <PriceScene act="discount" />
          <StageProgress total={DISCOUNT_STEPS.length} done={1} waiting stepMs={STEP_EVERY_MS} />
          <Box w="100%" pt={1}>
            <StepTimeline steps={DISCOUNT_STEPS} done={1} />
          </Box>
          <Text color="#A1A1AA" fontSize="sm">
            Your budget: {pounds(view.budgetPence / 100)}. This usually takes a minute or two.
            Keep this page open and your new price will appear here.
          </Text>
          <RefreshButton refreshing={refreshing} note={refreshNote} onRefresh={() => { void refreshPrice(); }} />
          {view.price ? <PayInstead price={view.price} paying={paying} error={error} onPay={(total) => { void pay(total); }} /> : null}
          <CallLine />
        </VStack>
      )}

      {view.kind === 'discount' && view.overdue && (
        <VStack gap={4} w="100%" className="tr-stage">
          <CallingScene />
          <Text color="#FAFAFA" fontSize="lg" fontWeight="600">We&apos;ll call you about a discount</Text>
          <Text color="#A1A1AA" fontSize="sm">
            We&apos;ll call you shortly. If your new price is ready first, it will appear here.
          </Text>
          <CallNowButton />
          <RefreshButton refreshing={refreshing} note={refreshNote} onRefresh={() => { void refreshPrice(); }} />
          {view.price ? <PayInstead price={view.price} paying={paying} error={error} onPay={(total) => { void pay(total); }} /> : null}
        </VStack>
      )}

      {(view.kind === 'priced' || view.kind === 'awaiting') && (
        <PriceCard
          price={view.price}
          notice={view.notice}
          error={error}
          paying={paying}
          canAskDiscount={view.kind === 'priced' && view.canAskDiscount}
          discount={view.kind === 'priced' ? view.discount : null}
          onPay={() => { void pay(view.price.totalPence); }}
          onNotHappy={() => setView({ kind: 'budget', price: view.price, phase: 'moment' })}
        />
      )}

      {view.kind === 'priced' && view.popup && (
        <PricePopup
          price={view.price}
          error={error}
          paying={paying}
          canAskDiscount={view.canAskDiscount}
          discount={view.discount}
          onPay={() => { void pay(view.price.totalPence); }}
          onNotHappy={() => setView({ kind: 'budget', price: view.price, phase: 'moment' })}
          onClose={() => setView({ ...view, popup: false })}
        />
      )}

      {view.kind === 'manual' && (
        <Message
          title="We'll call you with your price"
          detail="We'll call you shortly with your price."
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
        <Booked detail="We have your booking. If you need anything, call us." booking={view.booking} />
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

/** The big orange "Call us now" button. */
function CallNowButton() {
  return (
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
  );
}

/** Checks for the price at once, for a customer who does not want to wait for the page. */
function RefreshButton({ refreshing, note, onRefresh }: { refreshing: boolean; note: string; onRefresh: () => void }) {
  return (
    <VStack gap={2} w="100%">
      <Button
        w="100%"
        h="48px"
        variant="outline"
        bg="transparent"
        borderColor="#3F3F46"
        color="#FAFAFA"
        fontWeight="600"
        borderRadius="12px"
        _hover={{ bg: '#18181B' }}
        onClick={onRefresh}
        disabled={refreshing}
      >
        <Box
          as="span"
          aria-hidden="true"
          display="inline-block"
          className="tr-anim"
          style={refreshing ? { animation: 'tr-spin .8s linear infinite' } : undefined}
        >
          ↻
        </Box>
        {refreshing ? 'Checking…' : 'Refresh price'}
      </Button>
      {note ? <Text color="#A1A1AA" fontSize="xs" role="status">{note}</Text> : null}
    </VStack>
  );
}

/** While a discount is checked, the price shown before can still be paid. */
function PayInstead({ price, paying, error, onPay }: {
  price: CustomerPrice;
  paying: boolean;
  error: string;
  onPay: (totalPence: number) => void;
}) {
  return (
    <VStack gap={1} w="100%">
      {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
      <Button
        variant="ghost"
        color="#F97316"
        fontWeight="600"
        fontSize="sm"
        _hover={{ bg: 'transparent', textDecoration: 'underline' }}
        onClick={() => onPay(price.totalPence)}
        loading={paying}
      >
        Or book now at {pounds(price.total)}
      </Button>
    </VStack>
  );
}

/** "Are you happy with this price?" Yes pays it; No asks for the customer's budget. */
function HappyQuestion({ total, paying, onYes, onNo }: { total: number; paying: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <VStack gap={3} w="100%">
      <Text color="#FAFAFA" fontSize="md" fontWeight="600">Are you happy with this price?</Text>
      <Box display="flex" gap={3} w="100%">
        <Button
          flex="1"
          h="56px"
          variant="outline"
          bg="transparent"
          borderColor="#3F3F46"
          color="#FAFAFA"
          fontSize="16px"
          fontWeight="700"
          borderRadius="12px"
          _hover={{ bg: '#18181B' }}
          onClick={onNo}
          disabled={paying}
        >
          No
        </Button>
        <Button
          flex="2"
          h="56px"
          bg="#F97316"
          color="#09090B"
          fontSize="16px"
          fontWeight="700"
          borderRadius="12px"
          _hover={{ bg: '#EA580C' }}
          onClick={onYes}
          loading={paying}
          disabled={paying}
        >
          Yes, pay {pounds(total)}
        </Button>
      </Box>
    </VStack>
  );
}

/** The budget question, after "No" to the price. */
function BudgetForm({ price, onSend, onBack }: {
  price: CustomerPrice;
  onSend: (budgetPence: number) => Promise<string | null>;
  onBack: () => void;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const submit = async () => {
    if (sending) return;
    const budgetPence = parseBudget(text);
    if (budgetPence == null) {
      setError('Please enter your budget in pounds, for example 90.');
      return;
    }
    setSending(true);
    setError('');
    const problem = await onSend(budgetPence);
    // Sent: the page has moved on. Not sent: say why, and let them try again.
    if (problem) {
      setError(problem);
      setSending(false);
    }
  };
  return (
    <VStack gap={4} w="100%" className="tr-stage">
      <VStack gap={1}>
        <Text color="#FAFAFA" fontSize="xl" fontWeight="700">What&apos;s your budget?</Text>
        <Text color="#A1A1AA" fontSize="sm">
          Tell us what you&apos;d like to pay, and we&apos;ll check if we can offer you a discount.
        </Text>
      </VStack>
      <Box position="relative" w="100%">
        <Text
          as="span"
          position="absolute"
          left="18px"
          top="50%"
          transform="translateY(-50%)"
          color="#F97316"
          fontSize="26px"
          fontWeight="700"
          pointerEvents="none"
          zIndex={1}
          aria-hidden="true"
        >
          £
        </Text>
        <Input
          aria-label="Your budget in pounds"
          placeholder="0.00"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            if (error) setError('');
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void submit();
          }}
          inputMode="decimal"
          enterKeyHint="send"
          autoComplete="off"
          maxLength={9}
          bg="#27272A"
          borderColor={error ? '#F87171' : '#3F3F46'}
          color="#FAFAFA"
          h="64px"
          fontSize="26px"
          fontWeight="700"
          textAlign="center"
          borderRadius="12px"
          disabled={sending}
        />
      </Box>
      <Text color="#71717A" fontSize="xs">Your price now: {pounds(price.total)}</Text>
      {error ? <Text color="red.300" fontSize="sm" role="alert">{error}</Text> : null}
      <PrimaryButton onClick={() => { void submit(); }} loading={sending}>Check for a discount</PrimaryButton>
      <Button variant="ghost" color="#A1A1AA" fontSize="sm" _hover={{ bg: 'transparent', color: '#FAFAFA' }} onClick={onBack} disabled={sending}>
        Back to my price
      </Button>
      <CallLine />
    </VStack>
  );
}

function CallLine() {
  return (
    <Text color="#71717A" fontSize="xs">
      Prefer to talk? Call <Link href="tel:03330152519" color="#F97316">{PHONE}</Link>
    </Text>
  );
}

function PriceCard({ price, notice, error, paying, canAskDiscount, discount, onPay, onNotHappy }: {
  price: CustomerPrice;
  notice: string | null;
  error: string;
  paying: boolean;
  canAskDiscount: boolean;
  discount: DiscountAnswer | null;
  onPay: () => void;
  onNotHappy: () => void;
}) {
  const note = discountNote(discount);
  const was = priceBefore(discount);
  const when = price.bookingType === 'scheduled' && price.scheduledAt
    ? `Booked for ${new Date(price.scheduledAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}`
    : price.etaMinutes != null && price.etaMinutes > 0
    ? `Nearest fitter about ${price.etaMinutes} min away`
    : null;
  return (
    <VStack gap={4} w="100%" className="tr-stage">
      <Box display="flex" alignItems="center" justifyContent="center" gap={2}>
        <SuccessTick size={30} burst={false} />
        <Text color="#FAFAFA" fontSize="lg" fontWeight="600">{was != null ? 'Your new price' : 'Your price is ready'}</Text>
      </Box>
      {notice ? <Text color="#FBBF24" fontSize="sm">{notice}</Text> : null}
      {/* The total only, as the owner asked: no line-by-line breakdown. */}
      <Box w="100%" bg="#18181B" border="1px solid #27272A" borderRadius="14px" p={6} textAlign="center">
        <Text color="#A1A1AA" fontSize="sm" fontWeight="600">Total{price.vatAmount > 0 ? ' (inc. VAT)' : ''}</Text>
        {was != null ? (
          <Text color="#71717A" fontSize="lg" fontWeight="600" textDecoration="line-through" mt={1}>
            <span className="sr-only">Was </span>{pounds(was / 100)}
          </Text>
        ) : null}
        <Text color="#F97316" fontSize="40px" fontWeight="700" lineHeight="1.1" mt={1} aria-label={pounds(price.total)}>
          <CountUp to={price.total} />
        </Text>
        {when ? <Text color="#A1A1AA" fontSize="xs" mt={3}>{when}</Text> : null}
      </Box>
      {note ? <Text color={note.good ? '#4ADE80' : '#A1A1AA'} fontSize="sm" fontWeight="600">{note.text}</Text> : null}
      {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
      {canAskDiscount ? (
        <HappyQuestion total={price.total} paying={paying} onYes={onPay} onNo={onNotHappy} />
      ) : (
        <PrimaryButton onClick={onPay} loading={paying}>Pay {pounds(price.total)} securely</PrimaryButton>
      )}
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

/** The price just confirmed (or the answer to a discount request), over the page, with the pay button. */
function PricePopup({ price, error, paying, canAskDiscount, discount, onPay, onNotHappy, onClose }: {
  price: CustomerPrice;
  error: string;
  paying: boolean;
  canAskDiscount: boolean;
  discount: DiscountAnswer | null;
  onPay: () => void;
  onNotHappy: () => void;
  onClose: () => void;
}) {
  const was = priceBefore(discount);
  const note = discountNote(discount);
  const title = was != null
    ? 'Good news! Your new price'
    : discount?.outcome === 'price' ? 'This is our best price' : 'Your price is ready';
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
      aria-label={title}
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
            <ConfirmedStamp label={was != null ? 'Discount applied' : 'Price confirmed'} />
          </Box>
          <Text color="#FAFAFA" fontSize="xl" fontWeight="700">{title}</Text>
          {was != null ? (
            <Text color="#71717A" fontSize="xl" fontWeight="600" textDecoration="line-through" mb={-3}>
              <span className="sr-only">Was </span>{pounds(was / 100)}
            </Text>
          ) : null}
          <Text color="#F97316" fontSize="44px" fontWeight="700" lineHeight="1.1" aria-label={pounds(price.total)}>
            <CountUp to={price.total} />
          </Text>
          {/* "Our best price" is the title already; every other answer has its line. */}
          {note && !(discount?.outcome === 'price' && was == null)
            ? <Text color={note.good ? '#4ADE80' : '#A1A1AA'} fontSize="sm" fontWeight="600">{note.text}</Text>
            : null}
          {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
          {canAskDiscount ? (
            <HappyQuestion total={price.total} paying={paying} onYes={onPay} onNo={onNotHappy} />
          ) : (
            <PrimaryButton onClick={onPay} loading={paying}>Pay {pounds(price.total)} securely</PrimaryButton>
          )}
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
