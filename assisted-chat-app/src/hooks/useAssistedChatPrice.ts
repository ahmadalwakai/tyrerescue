import { getBookingTimingPayload, getBookingScheduleError, assertBookingTimingResponse } from '@/lib/booking-schedule';
import { useCallback, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import {
  buildAssistedChatVehiclePayload,
  buildBookingTyreLinePayload,
  isAssistedChatServiceOnly,
  primaryBookingTyreLine,
  totalBookingTyreQuantity,
  validateBookingTyreLines,
} from '@/lib/assisted-chat-workflow';
import {
  ASSISTED_CHAT_ADMIN_DISTANCE_LIMIT_MILES,
  getAssistedChatPricingContext,
} from '@/lib/pricing-context';
import type {
  AssistedChatDraft,
  AssistedChatQuoteBreakdown,
  BookingTyreLine,
  PriceDraftOptions,
  PriceDraftResult,
  QuickBookCreateResponse,
  QuickBookPatchResponse,
} from '@/types/assisted-chat';
import {
  PLACEHOLDER_CUSTOMER_NAME as PLACEHOLDER_NAME,
  PLACEHOLDER_CUSTOMER_PHONE as PLACEHOLDER_PHONE,
  sendableCustomerEmail,
  sendableCustomerName,
  sendableCustomerPhone,
  sendableVehicle,
} from '@/lib/optional-customer-fields';

const LOCKING_NUT_REASON = 'Locking wheel nut removal';
const QUOTE_STAGE_LABELS = ['Checking details', 'Calculating price', 'Saving quote'] as const;
const QUOTE_STAGE_MS = 450;
const STALE_PRICE_MESSAGE = 'The draft or account changed while pricing. Press Get price & ETA again.';

export interface UseAssistedChatPriceArgs {
  draft: AssistedChatDraft;
  update: (patch: Partial<AssistedChatDraft>) => void;
}

export function useAssistedChatPrice({ draft: currentDraft, update }: UseAssistedChatPriceArgs) {
  const [loading, setLoading] = useState(false);
  const [stageIdx, setStageIdx] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(false);

  const runStagedDelay = useCallback(() => {
    return new Promise<void>((resolve) => {
      let stage = 0;
      setStageIdx(0);
      const tick = () => {
        stage += 1;
        if (stage >= QUOTE_STAGE_LABELS.length) {
          resolve();
          return;
        }
        setStageIdx(stage);
        setTimeout(tick, QUOTE_STAGE_MS);
      };
      setTimeout(tick, QUOTE_STAGE_MS);
    });
  }, []);

  const applyQuote = useCallback(
    (
      quickBookingId: string,
      breakdown: QuickBookCreateResponse['booking']['priceBreakdown'],
      distanceKm: string | null,
      fallbackLines: BookingTyreLine[],
    ): AssistedChatQuoteBreakdown | null => {
      if (!breakdown) {
        setError('Pricing engine returned no breakdown.');
        return null;
      }

      const pricingDistanceMiles = breakdown.distanceMiles ?? breakdown.pricingDistanceMiles ?? null;
      const pricingDistanceKm =
        pricingDistanceMiles != null
          ? pricingDistanceMiles * 1.60934
          : distanceKm
          ? Number(distanceKm)
          : null;
      const quote: AssistedChatQuoteBreakdown = {
        bookingType: breakdown.bookingType,
        scheduledAt: breakdown.scheduledAt,
        subtotal: breakdown.subtotal,
        vatAmount: breakdown.vatAmount,
        total: breakdown.total,
        lineItems: breakdown.lineItems,
        serviceOrigin: breakdown.serviceOrigin ?? null,
        distanceKm: pricingDistanceKm,
        distanceMiles: pricingDistanceMiles,
        serviceDistanceMiles: breakdown.serviceDistanceMiles ?? null,
        pricingDistanceMiles,
        pricingDurationMinutes: breakdown.pricingDurationMinutes ?? null,
        garageDistanceMiles: breakdown.garageDistanceMiles ?? null,
        pricingDistanceSource: breakdown.pricingDistanceSource ?? null,
        distanceFloorApplied: breakdown.distanceFloorApplied ?? null,
        fittingPrice: breakdown.fittingPrice ?? null,
        tyrePrice: breakdown.tyrePrice ?? null,
        totalPrice: breakdown.totalPrice ?? null,
        tyreLines: breakdown.tyreLines ?? buildBookingTyreLinePayload(fallbackLines),
        adminAdjustmentAmount: breakdown.adminAdjustmentAmount ?? null,
        adminAdjustmentReason: breakdown.adminAdjustmentReason ?? null,
      };

      // Note: `manualPriceGbp` is deliberately preserved across re-pricing.
      // Only EditQuotePriceModal (or a 404 reset) can change/clear it; the
      // operator's typed final price must survive a fresh engine recalc.
      update({
        quickBookingId,
        savedQuoteId: null,
        savedQuoteRef: null,
        quote,
        priceNeedsRefresh: false,
        paymentChoice: null,
        paymentLink: null,
        dispatchedRefNumber: null,
        dispatchedBookingId: null,
      });
      return quote;
    },
    [update],
  );

  const priceDraft = useCallback(async (
    draft: AssistedChatDraft,
    options: PriceDraftOptions = {},
  ): Promise<PriceDraftResult> => {
    if (inflight.current) return { ok: false, code: 'busy', error: 'A price is already being calculated.' };
    const invalid = (m: string): PriceDraftResult => {
      setError(m);
      return { ok: false, code: 'invalid', error: m };
    };
    setError(null);
    if (draft.bookingTimingNeedsReview) {
      return invalid('Open Bookings to review this booking’s appointment before changing its price.');
    }
    const scheduleError = getBookingScheduleError(draft);
    if (scheduleError) return invalid(scheduleError);

    const serviceType = draft.serviceType ?? 'fit';
    const isServiceOnly = isAssistedChatServiceOnly(serviceType);
    const tyreError = isServiceOnly ? null : validateBookingTyreLines(draft.tyreLines);
    if (tyreError) return invalid(tyreError);
    if (!isServiceOnly && !draft.tyreConfirmedFromSidewall) {
      return invalid('Confirm the tyre size from the sidewall before pricing.');
    }
    const primaryTyre = primaryBookingTyreLine(draft);
    const tyreLines = isServiceOnly ? [] : buildBookingTyreLinePayload(draft.tyreLines);
    const totalTyreCount = isServiceOnly ? 1 : totalBookingTyreQuantity(draft.tyreLines) || primaryTyre.quantity;
    // Optional fields the server would reject are left out (owner's rule:
    // only the tyre size and the postcode are required for a price).
    const vehicle = sendableVehicle(buildAssistedChatVehiclePayload(draft));
    const customerName = sendableCustomerName(draft.customer.name) ?? PLACEHOLDER_NAME;
    const customerPhone = sendableCustomerPhone(draft.customer.phone) ?? PLACEHOLDER_PHONE;
    const customerEmail = sendableCustomerEmail(draft.customer.email);
    if (!isServiceOnly && draft.lockingNut.answer === 'no') {
      const charge = draft.lockingNut.chargeGbp;
      if (charge == null || !Number.isFinite(charge) || charge < 0) {
        return invalid('Enter a valid GBP amount for the locking wheel nut removal charge.');
      }
    }
    if (draft.location.lat == null || draft.location.lng == null) {
      return invalid(
        draft.location.method === 'link'
          ? 'Wait for the customer to share their location before pricing.'
          : 'Select the customer address from the suggestions before pricing.',
      );
    }

    const lockingNutCharge =
      !isServiceOnly && draft.lockingNut.answer === 'no' && draft.lockingNut.chargeGbp != null
        ? draft.lockingNut.chargeGbp
        : 0;
    const adjustmentPayload =
      lockingNutCharge > 0
        ? {
            adminAdjustmentAmount: lockingNutCharge,
            adminAdjustmentReason: LOCKING_NUT_REASON,
          }
        : {
            adminAdjustmentAmount: 0,
            adminAdjustmentReason: null,
          };

    inflight.current = true;
    setLoading(true);
    setStageIdx(0);

    try {
      const apiCall = (async () => {
        if (!draft.quickBookingId) {
          const created = await api.post<QuickBookCreateResponse>('/api/admin/quick-book', {
            customerName,
            customerPhone,
            customerEmail: customerEmail ?? undefined,
            // The confirmation email mode is checked again when the booking is
            // made; without a valid email it must not block the price.
            customerEmailMode: customerEmail ? draft.customerEmailMode : 'walk_in_customer',
            locationMethod: draft.location.method,
            locationAddress: draft.location.address || undefined,
            locationLat: draft.location.lat,
            locationLng: draft.location.lng,
            serviceType,
            tyreSize: isServiceOnly ? undefined : primaryTyre.size,
            tyreCount: totalTyreCount,
            tyreLines,
            items: tyreLines,
            vehicle,
            ...adjustmentPayload,
            pricingContext: getAssistedChatPricingContext(draft),
          ...getBookingTimingPayload(draft),
            adminDistanceLimitMiles: ASSISTED_CHAT_ADMIN_DISTANCE_LIMIT_MILES,
            notes: draft.note || undefined,
            virtualLandlineInteractionId: draft.virtualLandlineInteractionId ?? undefined,
          });
          assertBookingTimingResponse(draft, created.booking);
          return {
            quickBookingId: created.booking.id,
            breakdown: created.booking.priceBreakdown,
            distanceKm: created.booking.distanceKm,
          };
        }

        const patched = await api.patch<QuickBookPatchResponse>(`/api/admin/quick-book/${draft.quickBookingId}`, {
          customerName,
          customerPhone,
          customerEmail: customerEmail ?? '',
          locationLat: draft.location.lat,
          locationLng: draft.location.lng,
          locationAddress: draft.location.address || null,
          locationPostcode: draft.location.postcode || null,
          serviceType,
          tyreSize: isServiceOnly ? null : primaryTyre.size,
          tyreCount: totalTyreCount,
          tyreLines,
          items: tyreLines,
          vehicle,
          notes: draft.note || null,
          ...adjustmentPayload,
          pricingContext: getAssistedChatPricingContext(draft),
            ...getBookingTimingPayload(draft),
          adminDistanceLimitMiles: ASSISTED_CHAT_ADMIN_DISTANCE_LIMIT_MILES,
        });
        assertBookingTimingResponse(draft, patched.booking);
        return {
          quickBookingId: draft.quickBookingId,
          breakdown: patched.booking.priceBreakdown,
          distanceKm: patched.booking.distanceKm,
        };
      })();

      const [result] = await Promise.all([apiCall, runStagedDelay()]);
      if (options.isCurrent && !options.isCurrent()) return { ok: false, code: 'stale', error: STALE_PRICE_MESSAGE };
      const quote = applyQuote(result.quickBookingId, result.breakdown, result.distanceKm, draft.tyreLines);
      return quote
        ? { ok: true, quote, quickBookingId: result.quickBookingId }
        : { ok: false, code: 'server', error: 'Pricing engine returned no breakdown.' };
    } catch (err) {
      // The account, draft or composer changed while the request was in
      // flight: discard the outcome without touching the draft or the error.
      if (options.isCurrent && !options.isCurrent()) return { ok: false, code: 'stale', error: STALE_PRICE_MESSAGE };
      // Stale quick_booking row (deleted by another admin, expired cleanup,
      // or wiped DB in dev) — clear the saved id so the next press creates
      // a fresh one. Never crash, never loop.
      if (err instanceof ApiError && err.status === 404 && draft.quickBookingId) {
        update({
          quickBookingId: null,
          savedQuoteId: null,
          savedQuoteRef: null,
          quote: null,
          priceNeedsRefresh: true,
          manualPriceGbp: null,
          paymentChoice: null,
          paymentLink: null,
          dispatchedRefNumber: null,
          dispatchedBookingId: null,
        });
        const message = 'This quick booking session expired. Tap Get Price again to start a new one.';
        setError(message);
        return { ok: false, code: 'expired', error: message };
      } else if (err instanceof ApiError && err.status === 422) {
        update({
          quote: null,
          priceNeedsRefresh: true,
          paymentChoice: null,
          paymentLink: null,
          dispatchedRefNumber: null,
          dispatchedBookingId: null,
        });
        setError(err.message);
        return { ok: false, code: 'manual_quote', error: err.message };
      } else if (err instanceof ApiError && err.status === 409) {
        setError(err.message);
        return { ok: false, code: 'conflict', error: err.message };
      } else {
        const message = err instanceof Error ? err.message : 'Unknown error';
        setError(message);
        return { ok: false, code: 'server', error: message };
      }
    } finally {
      setLoading(false);
      setStageIdx(-1);
      inflight.current = false;
    }
  }, [applyQuote, runStagedDelay, update]);

  // Zero parameters on purpose: PriceSummary passes the press event as the
  // first argument, and it must never be mistaken for a draft.
  const getPrice = useCallback(async () => {
    await priceDraft(currentDraft);
  }, [currentDraft, priceDraft]);

  return {
    getPrice,
    priceDraft,
    loading,
    stageIdx,
    stageLabels: QUOTE_STAGE_LABELS,
    error,
    setError,
  };
}
