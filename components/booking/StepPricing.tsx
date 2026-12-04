'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Box, VStack, HStack, Text, Button, Spinner } from '@chakra-ui/react';
import { FittingLocation, SHOP_ADDRESS_SHORT, SLOT_TAKEN_NOTICE, WizardState, WizardStep } from './types';
import { formatPrice, PricingBreakdown } from '@/lib/pricing-engine';
import { summariseQuoteForCustomer } from '@/lib/quote-customer-summary';
import { colorTokens as c, outlineButtonProps } from '@/lib/design-tokens';
import { pickEmergencyTyre } from '@/lib/budget-inventory';
import { trackBookingStepError, trackCallClick } from '@/lib/analytics/gtag';
import { anim } from '@/lib/animations';
import { API } from '@/lib/api-endpoints';

interface StepPricingProps {
  state: WizardState;
  updateState: (updates: Partial<WizardState>) => void;
  goToNext: () => void;
  goToPrev: () => void;
  goToStep?: (step: WizardStep) => void;
  /** Called when a quote request finishes (success or failure). */
  onQuoteSettled?: () => void;
}

/** Auto-lookup cheapest matching tyre for emergency bookings that need replacement */
async function findCheapestMatchingTyre(
  tyreSize: { width: string; aspect: string; rim: string },
  quantity: number,
  service: 'fit' | 'assess',
): Promise<{
  tyreId: string;
  brand: string;
  pattern: string;
  sizeDisplay: string;
  unitPrice: number;
  quantity: number;
  service: 'fit' | 'assess';
} | null> {
  const params = new URLSearchParams({
    width: tyreSize.width,
    aspect: tyreSize.aspect,
    rim: tyreSize.rim,
    limit: '20',
  });
  const res = await fetch(`${API.TYRES}?${params}`);
  if (!res.ok) return null;
  const data = await res.json();
  const tyres: Array<{
    id: string; brand: string; pattern: string; sizeDisplay: string;
    priceNew: number | null; stockNew: number | null;
    tier?: string | null; isOrderOnly?: boolean; isLocalStock?: boolean | null;
  }> = data.tyres ?? [];

  // Emergency callouts are budget-only and fitted now: the cheapest budget
  // tyre we hold enough of, never a special-order or out-of-stock one.
  const tyre = pickEmergencyTyre(tyres, quantity);
  if (!tyre) return null;
  return {
    tyreId: tyre.id,
    brand: tyre.brand,
    pattern: tyre.pattern,
    sizeDisplay: tyre.sizeDisplay,
    unitPrice: tyre.priceNew!,
    quantity,
    service,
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
function noMatchingTyreMessage(size: { width: string; aspect: string; rim: string }): string {
  const label = size.width && size.aspect && size.rim
    ? `${size.width}/${size.aspect} R${size.rim}`
    : 'your';
  return `We can't price a ${label} replacement tyre online right now. Call us and we'll source one for you, or go back and check the tyre size.`;
}

/** Error carrying the quote API's error code for funnel reporting. */
class QuoteRequestError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

function quoteErrorCode(error: unknown): string {
  return error instanceof QuoteRequestError ? error.code : 'QUOTE_FAILED';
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
}: StepPricingProps) {
  const [timeRemaining, setTimeRemaining] = useState<number | null>(null);
  const [isExpired, setIsExpired] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [repairQuoteError, setRepairQuoteError] = useState<string | null>(null);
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

    async function fetchQuote() {
      setIsRefreshing(true);
      setRepairQuoteError(null);
      setLoadingTimedOut(false);
      try {
        // Determine how to build the quote request
        let finalServiceType: string;
        type TyreSel = { tyreId: string; quantity: number; service: string; requiresTpms: boolean; isPreOrder: boolean };
        let finalTyreSelections: TyreSel[];
        let autoTyre: Awaited<ReturnType<typeof findCheapestMatchingTyre>> = null;
        let isSendingAsRepair = false;

        if (
          needsAutoTyreLookup &&
          state.tyreSize.width &&
          state.tyreSize.aspect &&
          state.tyreSize.rim
        ) {
          // Emergency replacement/assess — auto-select cheapest matching tyre
          const svc = state.serviceType === 'assess' ? 'assess' as const : 'fit' as const;
          autoTyre = await findCheapestMatchingTyre(
            state.tyreSize,
            state.quantity || 1,
            svc,
          );
        }

        if (!autoTyre && needsAutoTyreLookup && state.conditionAssessment === 'replacement') {
          throw new QuoteRequestError(noMatchingTyreMessage(state.tyreSize), 'NO_MATCHING_TYRE');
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
        setRepairQuoteError(message);
        // Reset fetch key so user-triggered retry can re-attempt
        lastFetchKeyRef.current = '';
      } finally {
        inFlightRef.current = false;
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

      let autoTyre: Awaited<ReturnType<typeof findCheapestMatchingTyre>> = null;
      if (isEmergencyNeedsTyre) {
        const svc = state.serviceType === 'assess' ? 'assess' as const : 'fit' as const;
        autoTyre = await findCheapestMatchingTyre(
          state.tyreSize,
          state.quantity || 1,
          svc,
        );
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
          throw new QuoteRequestError(noMatchingTyreMessage(state.tyreSize), 'NO_MATCHING_TYRE');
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
    });
  }, [isRepairIntent, updateState]);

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

  if (!breakdown) {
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
              <a href="tel:03330152519" style={{ color: c.accent, fontWeight: 500 }} onClick={() => trackCallClick('booking_step_pricing_quote_error')}>
                0333 015 2519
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
              <a href="tel:03330152519" style={{ color: c.accent, fontWeight: 500 }} onClick={() => trackCallClick('booking_step_pricing_timeout')}>
                0333 015 2519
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
      <Box style={anim.fadeUp('0.5s')}>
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
      <Box borderWidth="1px" borderColor={c.border} borderRadius="lg" overflow="hidden" style={anim.fadeUp('0.5s', '0.1s')}>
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
      </Box>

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
        <Button {...outlineButtonProps} onClick={goToPrev} flex="1">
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
        >
          Continue to details
        </Button>
      </HStack>
    </VStack>
  );
}
