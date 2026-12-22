'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Box, VStack, HStack, Text, Button, Spinner } from '@chakra-ui/react';
import { FittingLocation, SHOP_ADDRESS_SHORT, SLOT_TAKEN_NOTICE, WizardState, WizardStep, cartItemCount } from './types';
import { BookingHelpLine } from './BookingHelpLine';
import { formatPrice, PricingBreakdown } from '@/lib/pricing-engine';
import { summariseQuoteForCustomer } from '@/lib/quote-customer-summary';
import { colorTokens as c, outlineButtonProps } from '@/lib/design-tokens';
import { pickEmergencyTyre, type EmergencyTyreCandidate } from '@/lib/budget-inventory';
import { parseTyreSizeInput } from '@/lib/tyre-size-input';
import { trackBookingStepError, trackCallClick } from '@/lib/analytics/gtag';
import { API } from '@/lib/api-endpoints';

interface StepPricingProps {
  state: WizardState;
  updateState: (updates: Partial<WizardState>) => void;
  goToNext: () => void;
  goToPrev: () => void;
  goToStep?: (step: WizardStep) => void;
  /** Called when a quote request finishes (success or failure). */
  onQuoteSettled?: () => void;
  /** Takes the customer to the service chooser, to book a time slot instead of an emergency callout. */
  onSwitchToScheduled?: () => void;
}

/**
 * The size as the wizard holds it. `commercial` is true only for a van (C)
 * size; a car size, and a draft saved before the flag existed, leaves it out.
 */
type QuotedTyreSize = { width: string; aspect: string; rim: string; commercial?: unknown };

function isVanSize(size: QuotedTyreSize): boolean {
  return size.commercial === true;
}

/** "195/75 R16C", as printed on the tyre, or null until all three parts are given. */
function tyreSizeLabel(size: QuotedTyreSize): string | null {
  if (!size.width || !size.aspect || !size.rim) return null;
  return `${size.width}/${size.aspect} R${size.rim}${isVanSize(size) ? 'C' : ''}`;
}

/**
 * The tyre list has no field for a van tyre: it is known only by the C that
 * ends its size ("195/75/R16C").
 */
export function isVanTyre(tyre: { sizeDisplay?: string | null }): boolean {
  const parsed = parseTyreSizeInput(tyre.sizeDisplay);
  return parsed.ok && parsed.size.endsWith('C');
}

export function cartHasCarTyreForVan(size: QuotedTyreSize, cart: Array<{ sizeDisplay?: string | null }>): boolean {
  return isVanSize(size) && cart.some((tyre) => !isVanTyre(tyre));
}

/**
 * The tyre an emergency callout is quoted with. A car tyre must never go on a
 * van, so a van size is matched against van tyres only, and with none of those
 * the customer gets the no-matching-tyre path. Any other size is picked as
 * before, from every tyre of that width, profile and rim.
 */
export function pickEmergencyTyreForSize<T extends EmergencyTyreCandidate & { sizeDisplay?: string | null }>(
  tyres: T[],
  quantity: number,
  commercial: unknown,
): T | null {
  return pickEmergencyTyre(commercial === true ? tyres.filter((tyre) => isVanTyre(tyre)) : tyres, quantity);
}

interface EmergencyTyreLine {
  tyreId: string;
  brand: string;
  pattern: string;
  sizeDisplay: string;
  unitPrice: number;
  quantity: number;
  service: 'fit' | 'assess';
}

interface EmergencyTyreLookup {
  tyre: EmergencyTyreLine | null;
  /**
   * True only when the whole tyre list was read and it shows no tyre we can
   * fit now. A list that could not be read, or was cut short, proves nothing
   * about our stock.
   */
  noneInStock: boolean;
}

/** Auto-lookup cheapest matching tyre for emergency bookings that need replacement */
export async function findCheapestMatchingTyre(
  tyreSize: QuotedTyreSize,
  quantity: number,
  service: 'fit' | 'assess',
  lastQuoteId: string | null | undefined,
): Promise<EmergencyTyreLookup> {
  const params = new URLSearchParams({
    width: tyreSize.width,
    aspect: tyreSize.aspect,
    rim: tyreSize.rim,
    limit: '20',
  });
  const res = await fetch(`${API.TYRES}?${params}`);
  if (!res.ok) return { tyre: null, noneInStock: false };
  const data = await res.json();
  const tyres: Array<{
    id: string; brand: string; pattern: string; sizeDisplay: string;
    priceNew: number | null; stockNew: number | null;
    tier?: string | null; isOrderOnly?: boolean; isLocalStock?: boolean | null;
  }> = data.tyres ?? [];

  // Emergency callouts are budget-only and fitted now: the cheapest budget
  // tyre we hold enough of, never a special-order or out-of-stock one.
  const tyre = pickEmergencyTyreForSize(tyres, quantity, tyreSize.commercial);
  if (!tyre) {
    // More tyres of this size than one page of the list: the one we could fit may be on the next.
    const cutShort = Number(data.pagination?.totalPages) > 1;
    return {
      tyre: null,
      noneInStock: !cutShort && !heldByOwnQuote(tyres, quantity, tyreSize.commercial, lastQuoteId),
    };
  }
  return {
    tyre: {
      tyreId: tyre.id,
      brand: tyre.brand,
      pattern: tyre.pattern,
      sizeDisplay: tyre.sizeDisplay,
      unitPrice: tyre.priceNew!,
      quantity,
      service,
    },
    noneInStock: false,
  };
}

const RECOVERY_LIMIT = 3;
const LOADING_TIMEOUT_MS = 20_000;
const SLOT_UNAVAILABLE_MESSAGE =
  'This time slot is no longer available. Please choose another time.';

/**
 * An emergency replacement must never be priced as a puncture repair: the
 * customer would pay a repair price and the driver would arrive without a tyre.
 */
function noMatchingTyreMessage(size: QuotedTyreSize): string {
  const label = tyreSizeLabel(size) ?? 'your';
  return `We can't price a ${label} replacement tyre online right now. Call us and we'll source one for you, or go back and check the tyre size.`;
}

/** Error carrying the quote API's error code for funnel reporting. */
class QuoteRequestError extends Error {
  readonly code: string;
  /**
   * True when the tyre list was read and holds no tyre we can fit on an
   * emergency callout. A list that could not be read proves nothing about our
   * stock, so it stays an ordinary error with a retry.
   */
  readonly sizeNotOnVans: boolean;
  constructor(message: string, code: string, sizeNotOnVans = false) {
    super(message);
    this.code = code;
    this.sizeNotOnVans = sizeNotOnVans;
  }
}

function quoteErrorCode(error: unknown): string {
  return error instanceof QuoteRequestError ? error.code : 'QUOTE_FAILED';
}

function isSizeNotOnVans(error: unknown): boolean {
  return error instanceof QuoteRequestError && error.sizeNotOnVans;
}

/** What one quote reserved for this customer, and until when. */
interface StockHold {
  until: number;
  lines: Array<{ tyreId: string; quantity: number }>;
}

/**
 * The stock holds the quote responses confirmed, by quote id. Kept outside the
 * component because the step is unmounted when the customer moves on and comes
 * back.
 */
const stockHolds = new Map<string, StockHold>();

/**
 * True when the quote response shows every tyre on the quote is reserved until
 * the quote expires. A repair has no tyre, and a tyre that is ordered in is
 * priced without a reservation, so neither is held.
 */
export function quoteHoldsStock(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const quote = data as { tyreDetails?: unknown; specialOrderRequired?: unknown; expiresAt?: unknown };
  return Array.isArray(quote.tyreDetails)
    && quote.tyreDetails.length > 0
    && quote.specialOrderRequired === false
    && typeof quote.expiresAt === 'string';
}

export function rememberStockHold(data: unknown): void {
  if (!quoteHoldsStock(data)) return;
  const quote = data as { quoteId?: unknown; expiresAt: string; tyreDetails: unknown[] };
  if (typeof quote.quoteId !== 'string') return;
  const lines = quote.tyreDetails.flatMap((detail) => {
    const { tyreId, quantity } = (detail ?? {}) as { tyreId?: unknown; quantity?: unknown };
    return typeof tyreId === 'string' && typeof quantity === 'number' ? [{ tyreId, quantity }] : [];
  });
  stockHolds.set(quote.quoteId, { until: new Date(quote.expiresAt).getTime(), lines });
}

/**
 * The tyre list takes every live hold off the stock it shows, the customer's
 * own last quote included. True when that hold alone is why no tyre was
 * picked: the size is in stock then, and must not be reported as missing.
 */
export function heldByOwnQuote<T extends EmergencyTyreCandidate & { sizeDisplay?: string | null }>(
  tyres: T[],
  quantity: number,
  commercial: unknown,
  lastQuoteId: string | null | undefined,
  now: number = Date.now(),
): boolean {
  const hold = lastQuoteId ? stockHolds.get(lastQuoteId) : undefined;
  if (!hold || !(hold.until > now)) return false;
  const withHoldBack = tyres.map((tyre) => {
    const held = hold.lines.reduce((sum, line) => (line.tyreId === tyre.id ? sum + line.quantity : sum), 0);
    return held > 0 ? { ...tyre, stockNew: (tyre.stockNew ?? 0) + held } : tyre;
  });
  return pickEmergencyTyreForSize(withHoldBack, quantity, commercial) !== null;
}

/** The time of day on the customer's own clock ("14:32"), or null for a date that cannot be read. */
export function clockTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

// Each line repeats a promise the site already makes on another page. Add
// nothing here that the site does not already say.
const PRICE_PROMISE = 'The price you see is the price you pay';
const EMERGENCY_QUOTE_REASSURANCES = [
  'Secure card payment',
  'Track your fitter live as they travel to you',
] as const;

function TickIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
      style={{ flexShrink: 0, marginTop: '3px' }}
    >
      <path d="M3 8.5l3.2 3.2L13 5" stroke={c.accent} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

interface SizeNotOnVansViewProps {
  size: QuotedTyreSize;
  quantity: number;
  onBack: () => void;
  onSwitchToScheduled?: () => void;
}

/** Shown when the tyre list was read and holds no tyre we can fit on an emergency callout. */
export function SizeNotOnVansView({ size, quantity, onBack, onSwitchToScheduled }: SizeNotOnVansViewProps) {
  const label = tyreSizeLabel(size);
  // "Size X is not on our vans" would be untrue when we hold one tyre and two were asked for.
  const sentence = !label
    ? 'This tyre size is not on our emergency vans right now.'
    : quantity > 1
    ? `We do not have ${quantity} tyres in size ${label} on our emergency vans right now.`
    : `Size ${label} is not on our emergency vans right now.`;
  const wayBack = label && quantity > 1
    ? 'Go back to change the size or the number of tyres.'
    : 'If that is not your size, go back and change it.';

  return (
    <VStack py={2} gap={4} align="stretch">
      <Box>
        <Text fontSize="xl" fontWeight="700" lineHeight="1.3" color={c.text}>
          {sentence}
        </Text>
        <Text fontSize="sm" color={c.muted} mt={2}>
          {wayBack}
        </Text>
      </Box>
      <BookingHelpLine step="pricing_no_tyre" tone="boxed" lead="We can still help." />
      {onSwitchToScheduled && (
        <Box p={4} bg={c.surface} borderRadius="md" borderWidth="1px" borderColor={c.border}>
          <Text fontSize="sm" color={c.muted}>
            Not urgent? A booked time slot has more tyres to choose from.
          </Text>
          <Button {...outlineButtonProps} mt={3} minH="48px" onClick={onSwitchToScheduled}>
            Book a time slot instead
          </Button>
        </Box>
      )}
      <Button {...outlineButtonProps} minH="48px" onClick={onBack}>
        Back
      </Button>
    </VStack>
  );
}

function apiErrorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === 'object') {
    const maybe = data as { message?: unknown; error?: unknown; details?: unknown };
    if (typeof maybe.message === 'string') return maybe.message;
    if (typeof maybe.error === 'string') {
      // A stock error says which tyre and how many are left; without it the
      // customer cannot tell that a smaller quantity would work.
      const detail = Array.isArray(maybe.details) && typeof maybe.details[0] === 'string'
        ? maybe.details[0]
        : null;
      return detail ? `${maybe.error}. ${detail}` : maybe.error;
    }
  }
  return fallback;
}

function isSlotUnavailablePayload(data: unknown): boolean {
  return Boolean(
    data &&
      typeof data === 'object' &&
      (data as { code?: unknown }).code === 'SLOT_UNAVAILABLE',
  );
}

export function StepPricing({
  state,
  updateState,
  goToNext,
  goToPrev,
  goToStep,
  onQuoteSettled,
  onSwitchToScheduled,
}: StepPricingProps) {
  const [timeRemaining, setTimeRemaining] = useState<number | null>(null);
  const [isExpired, setIsExpired] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [repairQuoteError, setRepairQuoteError] = useState<string | null>(null);
  // Set with every error: a size we do not hold gets its own view, not the retry screen.
  const [sizeNotOnVans, setSizeNotOnVans] = useState(false);
  const [loadingTimedOut, setLoadingTimedOut] = useState(false);
  const [buildSha, setBuildSha] = useState<string | null>(null);

  // Fetch build SHA once for support diagnostics
  useEffect(() => {
    fetch('/api/public/build-info')
      .then(r => r.json())
      .then(d => setBuildSha(d.gitSha ?? null))
      .catch(() => {});
  }, []);

  // Kept in a ref so a new callback identity never re-runs the quote effect.
  const onQuoteSettledRef = useRef(onQuoteSettled);
  useEffect(() => {
    onQuoteSettledRef.current = onQuoteSettled;
  }, [onQuoteSettled]);

  // Guards to prevent infinite re-fetch loops
  const inFlightRef = useRef(false);
  // True from the start of a quote request to its end. Unlike inFlightRef it is not reset
  // when the effect re-runs, so Retry can tell that a request is still on its way.
  const requestRunningRef = useRef(false);
  // Raised by Retry. Clearing quote fields that are already empty changes nothing the
  // effect watches, so without this a retry after a failed quote sent no request.
  const [retryCount, setRetryCount] = useState(0);
  const lastFetchKeyRef = useRef('');
  const recoveryCountRef = useRef(0);
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isRepairIntent =
    state.serviceType === 'repair' || state.conditionAssessment === 'repair';

  const handleSlotUnavailable = useCallback(() => {
    updateState({
      scheduledDate: null,
      scheduledTime: null,
      quoteId: null,
      breakdown: null,
      quoteExpiresAt: null,
      scheduleNotice: SLOT_TAKEN_NOTICE,
    });
    goToStep?.('schedule');
  }, [goToStep, updateState]);

  // Stable fingerprint of selectedTyres for dependency tracking
  const tyreFingerprint = useMemo(
    () =>
      isRepairIntent
        ? ''
        : state.selectedTyres.map(t => `${t.tyreId}:${t.quantity}:${t.service}`).join('|'),
    [isRepairIntent, state.selectedTyres],
  );

  // State-driven auto-recovery: reacts to pricing state, not just mount
  useEffect(() => {
    if (isRepairIntent) {
      const hasStaleRepairCart = state.selectedTyres.length > 0;
      const hasStaleTyrePricing =
        state.breakdown?.lineItems.some(item => item.type === 'tyre') ?? false;

      if (hasStaleRepairCart || hasStaleTyrePricing) {
        updateState({
          selectedTyres: [],
          fulfillmentOption: null,
          quoteId: null,
          breakdown: null,
          quoteExpiresAt: null,
        });
        return;
      }
    }

    // A van size with a car tyre still in the cart (the size was a car size
    // when the tyre was picked) is picked again. Without this the quote and
    // Continue would carry the car tyre.
    if (
      !isRepairIntent &&
      state.bookingType === 'emergency' &&
      cartHasCarTyreForVan(state.tyreSize, state.selectedTyres)
    ) {
      updateState({ selectedTyres: [], quoteId: null, breakdown: null, quoteExpiresAt: null });
      return;
    }

    // Already have a valid quote — nothing to do
    if (state.quoteId && state.breakdown) return;

    // Cannot fetch without location
    if (!state.lat || !state.lng) return;

    const isRepair = isRepairIntent;
    const hasTyres = !isRepair && state.selectedTyres.length > 0;
    // Emergency flow with assess/fit but no tyre selection step — treat as service-only quote
    const isEmergencyNoTyres =
      !isRepair && state.bookingType === 'emergency' && state.selectedTyres.length === 0;

    // Emergency replacement/assess needs auto tyre lookup (no tyre-selection step)
    const needsAutoTyreLookup =
      isEmergencyNoTyres && state.conditionAssessment !== 'repair';

    // Nothing quotable — no tyres and not a repair/emergency-without-tyres
    if (!isRepair && !hasTyres && !isEmergencyNoTyres) return;

    // Build a stable key from request inputs to avoid duplicate fetches
    const fetchKey = [
      state.lat,
      state.lng,
      state.bookingType,
      state.serviceType,
      isRepair || isEmergencyNoTyres
        ? `${state.serviceType ?? 'service'}:${state.quantity || 1}`
        : tyreFingerprint,
      state.fittingLocation ?? '',
      state.scheduledDate ?? '',
      state.scheduledTime ?? '',
    ].join('|');

    // Already fetched (or fetching) for these exact inputs
    if (fetchKey === lastFetchKeyRef.current) return;

    // Concurrent request guard
    if (inFlightRef.current) return;

    // Retry limit reached for this session
    if (recoveryCountRef.current >= RECOVERY_LIMIT) return;
    lastFetchKeyRef.current = fetchKey;
    recoveryCountRef.current += 1;
    inFlightRef.current = true;
    requestRunningRef.current = true;

    async function fetchQuote() {
      setIsRefreshing(true);
      setRepairQuoteError(null);
      setLoadingTimedOut(false);
      try {
        // Determine how to build the quote request
        let finalServiceType: string;
        type TyreSel = { tyreId: string; quantity: number; service: string; requiresTpms: boolean; isPreOrder: boolean };
        let finalTyreSelections: TyreSel[];
        let autoTyre: EmergencyTyreLine | null = null;
        let tyreListHasNone = false;
        let isSendingAsRepair = false;

        if (
          needsAutoTyreLookup &&
          state.tyreSize.width &&
          state.tyreSize.aspect &&
          state.tyreSize.rim
        ) {
          // Emergency replacement/assess — auto-select cheapest matching tyre
          const svc = state.serviceType === 'assess' ? 'assess' as const : 'fit' as const;
          const lookup = await findCheapestMatchingTyre(
            state.tyreSize,
            state.quantity || 1,
            svc,
            state.lastQuoteId,
          );
          autoTyre = lookup.tyre;
          tyreListHasNone = lookup.noneInStock;
        }

        if (!autoTyre && needsAutoTyreLookup && state.conditionAssessment === 'replacement') {
          throw new QuoteRequestError(noMatchingTyreMessage(state.tyreSize), 'NO_MATCHING_TYRE', tyreListHasNone);
        }

        if (autoTyre) {
          // Found a matching tyre — quote with tyre cost + fitting/assess fee
          finalServiceType = autoTyre.service;
          finalTyreSelections = [{
            tyreId: autoTyre.tyreId,
            quantity: autoTyre.quantity,
            service: autoTyre.service,
            requiresTpms: false,
            isPreOrder: false,
          }];
        } else if (isRepair || isEmergencyNoTyres) {
          // Pure repair OR emergency fallback (no matching tyres found)
          isSendingAsRepair = true;
          finalServiceType = 'repair';
          finalTyreSelections = [];
        } else {
          finalServiceType = state.conditionAssessment === 'repair' ? 'repair' : 'fit';
          finalTyreSelections = state.selectedTyres.map((t) => ({
            tyreId: t.tyreId,
            quantity: t.quantity,
            service: t.service,
            requiresTpms: t.requiresTpms ?? false,
            isPreOrder: t.isPreOrder ?? false,
          }));
        }

        const payload = {
            lat: state.lat,
            lng: state.lng,
            addressLine: state.address,
            bookingType: state.bookingType,
            serviceType: finalServiceType,
            tyreSelections: finalTyreSelections,
            quantity: isSendingAsRepair ? (state.quantity || 1) : undefined,
            fulfillmentOption: state.fulfillmentOption ?? undefined,
            fittingLocation: state.fittingLocation ?? undefined,
            scheduledAt:
              state.scheduledDate && state.scheduledTime
                ? new Date(`${state.scheduledDate}T${state.scheduledTime}`).toISOString()
                : undefined,
            replacesQuoteId: state.lastQuoteId ?? undefined,
        };
        const visitCount = typeof localStorage !== 'undefined' ? localStorage.getItem('tr_visit_count') || '1' : '1';
        const res = await fetch(API.BOOKINGS_QUOTE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-visit-count': visitCount },
          body: JSON.stringify(payload),
        });

        const data = await res.json();

        if (!res.ok) {
          if (isSlotUnavailablePayload(data)) {
            handleSlotUnavailable();
            throw new QuoteRequestError(apiErrorMessage(data, SLOT_UNAVAILABLE_MESSAGE), 'SLOT_UNAVAILABLE');
          }
          throw new QuoteRequestError(apiErrorMessage(data, 'Failed to get quote'), String((data as { code?: unknown })?.code ?? res.status));
        }

        // Validate response shape before updating state
        if (!data.quoteId || typeof data.quoteId !== 'string') {
          throw new Error('Invalid quote response — missing quote ID');
        }
        if (!data.breakdown || typeof data.breakdown !== 'object') {
          throw new Error('Invalid quote response — missing pricing breakdown');
        }

        rememberStockHold(data);
        updateState({
          quoteId: data.quoteId, lastQuoteId: data.quoteId,
          breakdown: data.breakdown,
          quoteExpiresAt: data.expiresAt,
          ...(autoTyre
            ? {
                selectedTyres: [{
                  tyreId: autoTyre.tyreId,
                  brand: autoTyre.brand,
                  pattern: autoTyre.pattern,
                  sizeDisplay: autoTyre.sizeDisplay,
                  quantity: autoTyre.quantity,
                  unitPrice: autoTyre.unitPrice,
                  service: autoTyre.service,
                }],
              }
            : isSendingAsRepair
            ? { selectedTyres: [] }
            : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to get quote';
        trackBookingStepError('pricing', quoteErrorCode(err), state.bookingType);
        setSizeNotOnVans(isSizeNotOnVans(err));
        setRepairQuoteError(message);
        // Reset fetch key so user-triggered retry can re-attempt
        lastFetchKeyRef.current = '';
      } finally {
        inFlightRef.current = false;
        requestRunningRef.current = false;
        setIsRefreshing(false);
        onQuoteSettledRef.current?.();
      }
    }

    fetchQuote();

    // Cleanup: only reset inFlightRef so the next effect run can proceed.
    // Do NOT cancel in-flight requests — React Strict Mode re-runs effects
    // (mount → cleanup → remount) which would cancel valid fetches via
    // a closure `cancelled` flag before the response arrives.
    return () => {
      inFlightRef.current = false;
    };
  }, [
    state.quoteId,
    state.breakdown,
    state.lat,
    state.lng,
    state.serviceType,
    state.bookingType,
    isRepairIntent,
    tyreFingerprint,
    updateState,
    state.conditionAssessment,
    state.address,
    state.quantity,
    state.tyreSize,
    state.fulfillmentOption,
    state.fittingLocation,
    state.scheduledDate,
    state.scheduledTime,
    state.selectedTyres,
    handleSlotUnavailable,
    retryCount,
  ]);

  // Hard fail-safe: never allow infinite loading spinner
  useEffect(() => {
    if (state.breakdown || repairQuoteError) {
      if (loadingTimerRef.current) {
        clearTimeout(loadingTimerRef.current);
        loadingTimerRef.current = null;
      }
      setLoadingTimedOut(false);
      return;
    }

    // Already timed out — don't restart
    if (loadingTimedOut) return;

    if (!loadingTimerRef.current) {
      loadingTimerRef.current = setTimeout(() => {
        loadingTimerRef.current = null;
        setLoadingTimedOut(true);
      }, LOADING_TIMEOUT_MS);
    }

    return () => {
      if (loadingTimerRef.current) {
        clearTimeout(loadingTimerRef.current);
        loadingTimerRef.current = null;
      }
    };
  }, [state.breakdown, repairQuoteError, loadingTimedOut]);

  // Calculate time remaining
  useEffect(() => {
    if (!state.quoteExpiresAt) return;

    const calculateTimeRemaining = () => {
      const expiresAt = new Date(state.quoteExpiresAt!).getTime();
      const now = Date.now();
      const remaining = Math.max(0, Math.floor((expiresAt - now) / 1000));

      // Set both ways: a renewed quote arrives with a later expiry, and the
      // old timer has usually marked the screen expired again while the
      // request was in flight. Setting only `true` left the new quote
      // shown as expired with Continue disabled.
      setIsExpired(remaining === 0);

      setTimeRemaining(remaining);
    };

    calculateTimeRemaining();
    const interval = setInterval(calculateTimeRemaining, 1000);

    return () => clearInterval(interval);
  }, [state.quoteExpiresAt]);

  // Format time as MM:SS
  const formatTime = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  // Refresh quote (without cart changes)
  const handleRefreshQuote = useCallback(async () => {
    setIsRefreshing(true);
    setIsExpired(false);

    try {
      const refreshAsRepairIntent =
        state.serviceType === 'repair' || state.conditionAssessment === 'repair';
      const isEmergencyNeedsTyre =
        !refreshAsRepairIntent &&
        state.bookingType === 'emergency' &&
        state.selectedTyres.length === 0 &&
        state.conditionAssessment !== 'repair' &&
        state.tyreSize.width &&
        state.tyreSize.aspect &&
        state.tyreSize.rim;

      let autoTyre: EmergencyTyreLine | null = null;
      let tyreListHasNone = false;
      if (isEmergencyNeedsTyre) {
        const svc = state.serviceType === 'assess' ? 'assess' as const : 'fit' as const;
        const lookup = await findCheapestMatchingTyre(
          state.tyreSize,
          state.quantity || 1,
          svc,
          state.lastQuoteId,
        );
        autoTyre = lookup.tyre;
        tyreListHasNone = lookup.noneInStock;
      }

      let refreshServiceType: string;
      type TyreSel = { tyreId: string; quantity: number; service: string; requiresTpms: boolean; isPreOrder: boolean };
      let refreshTyreSelections: TyreSel[];
      let refreshAsRepair = false;

      if (refreshAsRepairIntent) {
        refreshAsRepair = true;
        refreshServiceType = 'repair';
        refreshTyreSelections = [];
      } else if (autoTyre) {
        refreshServiceType = autoTyre.service;
        refreshTyreSelections = [{
          tyreId: autoTyre.tyreId,
          quantity: autoTyre.quantity,
          service: autoTyre.service,
          requiresTpms: false,
          isPreOrder: false,
        }];
      } else if (state.selectedTyres.length === 0) {
        if (state.bookingType === 'emergency' && state.conditionAssessment === 'replacement') {
          throw new QuoteRequestError(noMatchingTyreMessage(state.tyreSize), 'NO_MATCHING_TYRE', tyreListHasNone);
        }
        refreshAsRepair = true;
        refreshServiceType = 'repair';
        refreshTyreSelections = [];
      } else {
        refreshServiceType = state.conditionAssessment === 'repair' ? 'repair' : 'fit';
        refreshTyreSelections = state.selectedTyres.map((tyre) => ({
          tyreId: tyre.tyreId,
          quantity: tyre.quantity,
          service: tyre.service,
          requiresTpms: false,
          isPreOrder: tyre.isPreOrder ?? false,
        }));
      }

      const vc3 = typeof localStorage !== 'undefined' ? localStorage.getItem('tr_visit_count') || '1' : '1';
      const res = await fetch(API.BOOKINGS_QUOTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-visit-count': vc3 },
        body: JSON.stringify({
          lat: state.lat,
          lng: state.lng,
          addressLine: state.address,
          bookingType: state.bookingType,
          serviceType: refreshServiceType,
          tyreSelections: refreshTyreSelections,
          quantity: refreshAsRepair ? (state.quantity || 1) : undefined,
          fulfillmentOption: state.fulfillmentOption ?? undefined,
          fittingLocation: state.fittingLocation ?? undefined,
          scheduledAt: state.scheduledDate && state.scheduledTime
            ? new Date(`${state.scheduledDate}T${state.scheduledTime}`).toISOString()
            : undefined,
          replacesQuoteId: state.lastQuoteId ?? undefined,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        if (isSlotUnavailablePayload(data)) {
          handleSlotUnavailable();
          throw new QuoteRequestError(apiErrorMessage(data, SLOT_UNAVAILABLE_MESSAGE), 'SLOT_UNAVAILABLE');
        }
        throw new QuoteRequestError(apiErrorMessage(data, 'Failed to refresh quote'), String((data as { code?: unknown })?.code ?? res.status));
      }

      if (!data.quoteId || !data.breakdown) {
        throw new Error('Incomplete quote response');
      }

      rememberStockHold(data);
      updateState({
        quoteId: data.quoteId, lastQuoteId: data.quoteId,
        breakdown: data.breakdown,
        quoteExpiresAt: data.expiresAt,
        ...(autoTyre
          ? {
              selectedTyres: [{
                tyreId: autoTyre.tyreId,
                brand: autoTyre.brand,
                pattern: autoTyre.pattern,
                sizeDisplay: autoTyre.sizeDisplay,
                quantity: autoTyre.quantity,
                unitPrice: autoTyre.unitPrice,
                service: autoTyre.service,
              }],
            }
          : {}),
        ...(refreshAsRepair ? { selectedTyres: [] } : {}),
      });
    } catch (error) {
      trackBookingStepError('pricing', quoteErrorCode(error), state.bookingType);
      setSizeNotOnVans(isSizeNotOnVans(error));
      setRepairQuoteError(error instanceof Error ? error.message : 'Failed to refresh quote. Please try again.');
      // The error view (with Retry) is shown only when no quote is on screen.
      // Keeping the expired one here made a failed refresh look like nothing
      // had happened.
      if (quoteErrorCode(error) !== 'SLOT_UNAVAILABLE') {
        updateState({ quoteId: null, breakdown: null, quoteExpiresAt: null });
      }
    } finally {
      setIsRefreshing(false);
    }
  }, [state, updateState, handleSlotUnavailable]);

  // Manual retry handler — resets guards so the recovery effect can re-trigger
  const handleManualRetry = useCallback(() => {
    lastFetchKeyRef.current = '';
    recoveryCountRef.current = 0;
    setRepairQuoteError(null);
    setLoadingTimedOut(false);
    // Clear stale quote state to trigger the recovery effect
    updateState({
      quoteId: null,
      breakdown: null,
      quoteExpiresAt: null,
      ...(isRepairIntent ? { selectedTyres: [], fulfillmentOption: null } : {}),
      // An emergency tyre was picked for the customer and may have sold since: pick again.
      ...(state.bookingType === 'emergency' ? { selectedTyres: [] } : {}),
    });
    // A second request beside one still running would leave a second stock hold.
    // When that one ends it shows its quote, or its error with Retry again.
    if (!requestRunningRef.current) setRetryCount((count) => count + 1);
  }, [isRepairIntent, state.bookingType, updateState]);

  // A scheduled job can be fitted at the shop, which has no travel fee. The
  // customer changes the fitting place here and the recovery effect prices it
  // again, instead of walking back two steps or leaving.
  const canChangeFittingLocation =
    state.bookingType === 'scheduled' && state.fittingLocation !== null;
  const handleChangeFittingLocation = useCallback((next: FittingLocation) => {
    lastFetchKeyRef.current = '';
    recoveryCountRef.current = 0;
    setRepairQuoteError(null);
    setLoadingTimedOut(false);
    updateState({
      fittingLocation: next,
      quoteId: null,
      breakdown: null,
      quoteExpiresAt: null,
      ...(isRepairIntent ? { selectedTyres: [], fulfillmentOption: null } : {}),
    });
  }, [isRepairIntent, updateState]);

  const breakdown = state.breakdown as PricingBreakdown | null;
  const quoteDisplayText = `Total: ${formatPrice(breakdown?.total ?? 0)}`;
  const quoteSummary = breakdown
    ? summariseQuoteForCustomer(breakdown, {
        bookingType: state.bookingType,
        fittingLocation: state.fittingLocation,
      })
    : null;

  const isEmergency = state.bookingType === 'emergency';
  // Only what the availability step saved. No figure is made up when it is missing.
  const arrivalEstimate =
    isEmergency && typeof state.emergencyEtaLabel === 'string' ? state.emergencyEtaLabel.trim() : '';
  const heldUntil =
    isEmergency && !isExpired && state.quoteId !== null && stockHolds.has(state.quoteId)
      ? clockTime(state.quoteExpiresAt)
      : null;
  // A puncture that cannot be repaired needs a new tyre, which the repair quote
  // does not cover. The price promise is made only when the tyre is on the quote.
  const quoteIncludesTyre = breakdown?.lineItems.some((item) => item.type === 'tyre') ?? false;
  const reassurances = quoteIncludesTyre
    ? [PRICE_PROMISE, ...EMERGENCY_QUOTE_REASSURANCES]
    : EMERGENCY_QUOTE_REASSURANCES;

  if (!breakdown) {
    if (repairQuoteError && sizeNotOnVans) {
      return (
        <SizeNotOnVansView
          size={state.tyreSize}
          quantity={state.quantity || 1}
          onBack={goToPrev}
          onSwitchToScheduled={onSwitchToScheduled}
        />
      );
    }

    // Error state (API error or response validation failure)
    if (repairQuoteError) {
      return (
        <VStack py={12} gap={4}>
          <Box p={4} bg="rgba(239,68,68,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(239,68,68,0.3)" textAlign="center">
            <Text fontWeight="600" color="red.400" mb={2}>
              Unable to generate quote
            </Text>
            <Text color="red.300" fontSize="sm" mb={3}>
              {repairQuoteError}
            </Text>
            <Text color={c.muted} fontSize="sm">
              Please call us on{' '}
              <a href="tel:01312877618" style={{ color: c.accent, fontWeight: 500 }} onClick={() => trackCallClick('booking_step_pricing_quote_error')}>
                0131 287 7618
              </a>
            </Text>
            {buildSha && buildSha !== 'unknown' && (
              <Text color={c.muted} fontSize="xs" mt={1}>Build: {buildSha.slice(0, 7)}</Text>
            )}
          </Box>
          <HStack gap={3} justify="center">
            <Button {...outlineButtonProps} onClick={goToPrev}>
              Back
            </Button>
            <Button colorPalette="red" onClick={handleManualRetry}>
              Retry
            </Button>
          </HStack>
        </VStack>
      );
    }

    // Timed-out state — spinner has been showing too long
    if (loadingTimedOut) {
      return (
        <VStack py={12} gap={4}>
          <Box p={4} bg="rgba(225,29,46,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(225,29,46,0.3)" textAlign="center">
            <Text fontWeight="600" color={c.accent} mb={2}>
              Quote is taking longer than expected
            </Text>
            <Text color={c.muted} fontSize="sm" mb={3}>
              This may be due to a slow connection. You can retry or go back and try again.
            </Text>
            <Text color={c.muted} fontSize="sm">
              Need help? Call{' '}
              <a href="tel:01312877618" style={{ color: c.accent, fontWeight: 500 }} onClick={() => trackCallClick('booking_step_pricing_timeout')}>
                0131 287 7618
              </a>
            </Text>
            {buildSha && buildSha !== 'unknown' && (
              <Text color={c.muted} fontSize="xs" mt={1}>Build: {buildSha.slice(0, 7)}</Text>
            )}
          </Box>
          <HStack gap={3} justify="center">
            <Button {...outlineButtonProps} onClick={goToPrev}>
              Back
            </Button>
            <Button colorPalette="red" onClick={handleManualRetry}>
              Retry
            </Button>
          </HStack>
        </VStack>
      );
    }

    // Normal loading state (bounded by the timeout above)
    return (
      <VStack py={12}>
        <Spinner size="lg" />
        <Text>Loading pricing...</Text>
      </VStack>
    );
  }

  return (
    <VStack gap={6} align="stretch">
      <Box>
        <Text fontSize="2xl" fontWeight="700" mb={2} color={c.text}>
          Your quote
        </Text>

        {state.quoteNotice && (
          <Box
            p={3}
            mb={3}
            bg="rgba(34,197,94,0.1)"
            borderRadius="md"
            borderWidth="1px"
            borderColor="rgba(34,197,94,0.3)"
            role="status"
          >
            <Text color="green.400" fontSize="sm">{state.quoteNotice}</Text>
          </Box>
        )}

        {/* Countdown Timer */}
        {!isExpired && timeRemaining !== null && (
          <HStack
            p={3}
            bg={timeRemaining < 300 ? 'rgba(225,29,46,0.1)' : 'rgba(225,29,46,0.08)'}
            borderRadius="md"
            borderWidth="1px"
            borderColor={timeRemaining < 300 ? 'rgba(225,29,46,0.3)' : 'rgba(225,29,46,0.2)'}
          >
            <Text
              fontWeight="600"
              color={c.accent}
            >
              Quote expires in: {formatTime(timeRemaining)}
            </Text>
          </HStack>
        )}

        {isExpired && (
          <Box
            p={4}
            bg="rgba(239,68,68,0.1)"
            borderRadius="md"
            borderWidth="1px"
            borderColor="rgba(239,68,68,0.3)"
          >
            <Text fontWeight="600" color="red.400" mb={2}>
              This quote has expired
            </Text>
            <Text color="red.300" fontSize="sm" mb={3}>
              Prices and availability may have changed.
            </Text>
            <Button
              colorPalette="red"
              size="sm"
              minH="48px"
              onClick={handleRefreshQuote}
              disabled={isRefreshing}
            >
              {isRefreshing ? (
                <HStack>
                  <Spinner size="sm" />
                  <Text>Refreshing...</Text>
                </HStack>
              ) : (
                'Get New Quote'
              )}
            </Button>
          </Box>
        )}
      </Box>

      {/* Service Summary */}
      <Box p={4} bg={c.surface} borderRadius="md">
        <Text fontWeight="600" mb={2} color={c.text}>
          Service details
        </Text>
        <VStack align="stretch" gap={1} fontSize="sm" color={c.muted}>
          {!isRepairIntent &&
            state.selectedTyres.map((tyre, i) => (
              <Text key={i}>
                {tyre.quantity}x {tyre.brand} {tyre.pattern}
              </Text>
            ))}
          {state.conditionAssessment === 'repair' && (
            <Text>Puncture repair service</Text>
          )}
          {state.fittingLocation === 'shop' ? (
            <Text>Fitting at our shop: {SHOP_ADDRESS_SHORT}</Text>
          ) : (
            <Text>{state.address}</Text>
          )}
          {state.scheduledDate && state.scheduledTime && (
            <Text>
              {new Date(state.scheduledDate).toLocaleDateString('en-GB', {
                weekday: 'long',
                day: 'numeric',
                month: 'long',
              })}{' '}
              at {state.scheduledTime}
            </Text>
          )}
          {state.bookingType === 'emergency' && (
            <Text fontWeight="500" color={c.accent}>
              Emergency booking - fastest available driver
            </Text>
          )}
        </VStack>
      </Box>

      {/* Quote Price */}
      <Box borderWidth="1px" borderColor={c.border} borderRadius="lg" overflow="hidden">
        {quoteSummary && (
          <VStack align="stretch" gap={2} p={4} bg={c.surface}>
            {quoteSummary.rows.map((row) => (
              <HStack key={row.key} justify="space-between" align="start" gap={3}>
                <Box>
                  <Text fontSize="sm" color={c.text}>{row.label}</Text>
                  {row.detail && (
                    <Text fontSize="xs" color={c.muted}>{row.detail}</Text>
                  )}
                </Box>
                <Text fontSize="sm" fontWeight="600" color={c.text} whiteSpace="nowrap">
                  {formatPrice(row.amount)}
                </Text>
              </HStack>
            ))}
          </VStack>
        )}
        <HStack p={5} bg={c.accent}>
          <Text fontWeight="700" fontSize="lg" color={c.bg}>
            {quoteDisplayText}
          </Text>
        </HStack>
        {(arrivalEstimate || heldUntil) && (
          <VStack align="stretch" gap={1} px={5} py={3} bg={c.surface}>
            {arrivalEstimate && (
              <HStack justify="space-between" align="baseline" flexWrap="wrap" columnGap={3} rowGap={0}>
                <Text fontSize="sm" color={c.muted}>Estimated arrival</Text>
                <Text fontSize="lg" fontWeight="700" color={c.accent}>
                  {arrivalEstimate}
                </Text>
              </HStack>
            )}
            {heldUntil && (
              <Text fontSize="sm" color={c.muted}>
                {cartItemCount(state.selectedTyres) > 1 ? 'These tyres are' : 'This tyre is'} held for you until {heldUntil}.
              </Text>
            )}
          </VStack>
        )}
      </Box>

      {isEmergency && (
        <VStack as="ul" role="list" align="stretch" gap={1.5} m={0} p={0} listStyleType="none">
          {reassurances.map((line) => (
            <HStack as="li" key={line} align="flex-start" gap={2}>
              <TickIcon />
              <Text fontSize="sm" color={c.text}>{line}</Text>
            </HStack>
          ))}
        </VStack>
      )}

      {canChangeFittingLocation && !isExpired && (
        <Box p={4} bg={c.surface} borderRadius="md" borderWidth="1px" borderColor={c.border}>
          {state.fittingLocation === 'mobile' ? (
            <>
              <Text fontWeight="600" fontSize="sm" color={c.text}>
                Happy to come to us instead?
              </Text>
              <Text fontSize="sm" color={c.muted} mt={1}>
                Fitting at our shop ({SHOP_ADDRESS_SHORT}) has no travel fee. Same day and time.
              </Text>
              <Button
                {...outlineButtonProps}
                size="sm"
                mt={3}
                minH="44px"
                onClick={() => handleChangeFittingLocation('shop')}
              >
                See the price at the shop
              </Button>
            </>
          ) : (
            <>
              <Text fontSize="sm" color={c.muted}>
                This price is for fitting at our shop. Prefer us to come to your address?
              </Text>
              <Button
                {...outlineButtonProps}
                size="sm"
                mt={3}
                minH="44px"
                onClick={() => handleChangeFittingLocation('mobile')}
              >
                See the price at my address
              </Button>
            </>
          )}
        </Box>
      )}

      {/* Navigation */}
      <HStack gap={4} pt={4}>
        <Button {...outlineButtonProps} onClick={goToPrev} flex="1" minH="48px">
          Back
        </Button>
        <Button
          colorPalette="red"
          onClick={() => {
            if (state.quoteNotice) updateState({ quoteNotice: null });
            goToNext();
          }}
          disabled={isExpired || !breakdown || breakdown.total <= 0}
          flex="1"
          minH="48px"
        >
          Continue to details
        </Button>
      </HStack>

      {isEmergency && (
        <VStack align="stretch" gap={1} textAlign="center">
          <BookingHelpLine step="pricing" tone="boxed" lead="Want to talk it through first?" />
          {onSwitchToScheduled && (
            <Button
              variant="plain"
              alignSelf="center"
              h="auto"
              minH="48px"
              px={3}
              color={c.muted}
              fontSize="sm"
              fontWeight="500"
              textDecoration="underline"
              textUnderlineOffset="3px"
              whiteSpace="normal"
              _hover={{ color: c.text }}
              _focusVisible={{ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: c.accent, outlineOffset: '2px' }}
              onClick={onSwitchToScheduled}
            >
              Not urgent? Book a time slot instead
            </Button>
          )}
        </VStack>
      )}
    </VStack>
  );
}
