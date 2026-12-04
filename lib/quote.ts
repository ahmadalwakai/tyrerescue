/**
 * Pure quote calculator — produces a price-range estimate for a service +
 * tyre size + quantity. Used by the instant-quote page before the user
 * commits to the full booking flow.
 *
 * The job part (fitting, travel and, for an emergency, the priority fee) is
 * priced by the pricing engine itself with its default rules, so the estimate
 * cannot state a fee the booking flow does not charge. The tyre part is a
 * range per wheel size taken from the catalogue. Real totals still come from
 * the booking flow, which knows the address, the day and the tyre chosen.
 *
 * No I/O, no env access. Easy to unit test.
 */

import { calculatePricing, parsePricingRules } from '@/lib/pricing-engine';
import type { QuoteRequest, QuoteResult, QuoteServiceKey, TyreSize } from '@/types/vehicle';

/** Lowest and highest tyre price for one wheel size. */
interface TyreBand {
  low: number;
  high: number;
}

/**
 * Lowest and highest price per tyre, by rim diameter, among the tyres on sale
 * in the catalogue on 2026-12-04. A snapshot: it does not follow the
 * catalogue, so refresh it when prices move.
 */
const TYRE_BANDS_BY_RIM: Record<number, TyreBand> = {
  12: { low: 80, high: 80 },
  13: { low: 60, high: 75 },
  14: { low: 65, high: 90 },
  15: { low: 70, high: 105 },
  16: { low: 65, high: 115 },
  17: { low: 75, high: 160 },
  18: { low: 90, high: 210 },
  19: { low: 90, high: 190 },
  20: { low: 135, high: 280 },
  21: { low: 150, high: 190 },
  22: { low: 160, high: 290 },
  23: { low: 190, high: 375 },
};

const SMALLEST_RIM = 12;
const LARGEST_RIM = 23;

function bandFor(rim: number): TyreBand {
  if (TYRE_BANDS_BY_RIM[rim]) return TYRE_BANDS_BY_RIM[rim];
  if (rim < SMALLEST_RIM) return TYRE_BANDS_BY_RIM[SMALLEST_RIM];
  if (rim > LARGEST_RIM) return TYRE_BANDS_BY_RIM[LARGEST_RIM];
  // Half sizes: midway between the two neighbouring bands.
  const a = TYRE_BANDS_BY_RIM[Math.floor(rim)] ?? TYRE_BANDS_BY_RIM[16];
  const b = TYRE_BANDS_BY_RIM[Math.ceil(rim)] ?? TYRE_BANDS_BY_RIM[16];
  return {
    low: Math.round((a.low + b.low) / 2),
    high: Math.round((a.high + b.high) / 2),
  };
}

/** Ultra-low-profile fitments (<= 40 series on 18"+) are usually run-flats. */
function looksRunFlat(tyre: TyreSize): boolean {
  const aspect = Number(tyre.aspect);
  const rim = Number(tyre.rim);
  return Number.isFinite(aspect) && Number.isFinite(rim) && aspect <= 40 && rim >= 18;
}

function clampQuantity(q: number): number {
  if (!Number.isFinite(q)) return 1;
  if (q < 1) return 1;
  if (q > 4) return 4;
  return Math.floor(q);
}

const RULES = parsePricingRules([]);

/** Any weekday: the estimate leaves out weekend and bank holiday charges. */
const WEEKDAY = new Date('2026-12-09T11:00:00Z');

/** The upper figure assumes this much travel. */
export const ESTIMATE_FAR_MILES = 20;

/** Stand-in tyre price, taken off again: only the job part is wanted. */
const STAND_IN_TYRE = 100;

/**
 * What the booking flow charges for everything except the tyre: a visit to
 * the customer's address on a dry weekday with clear roads.
 */
export function estimateJobPart(
  service: QuoteServiceKey,
  quantity: number,
  distanceMiles: number,
): number {
  const isRepair = service === 'punctureRepair';
  const priced = calculatePricing(
    {
      tyreSelections: isRepair
        ? []
        : [{ tyreId: 'estimate', quantity, unitPrice: STAND_IN_TYRE, service: 'fit' }],
      ...(isRepair ? { serviceType: 'repair' as const, tyreQuantity: quantity } : {}),
      distanceMiles,
      bookingType: service === 'emergency' ? 'emergency' : 'scheduled',
      fittingLocation: 'mobile',
      bookingDate: WEEKDAY,
      isBankHoliday: false,
    },
    RULES,
  );
  const tyres = isRepair ? 0 : STAND_IN_TYRE * quantity;
  return Math.round((priced.total - tyres) * 100) / 100;
}

function labourPerTyre(service: QuoteServiceKey): number {
  if (service === 'emergency') return RULES.emergency_fit_labour_per_tyre;
  if (service === 'punctureRepair') return RULES.mobile_repair_labour_per_tyre;
  return RULES.mobile_fit_labour_per_tyre;
}

export function calculateQuote(request: QuoteRequest): QuoteResult {
  const { service, tyreSize } = request;
  const quantity = clampQuantity(request.quantity);

  const rim = Number.parseInt(tyreSize.rim, 10);
  const aspect = Number.parseInt(tyreSize.aspect, 10);
  const safeRim = Number.isFinite(rim) ? rim : 16;
  const band = bandFor(safeRim);

  const jobFrom = estimateJobPart(service, quantity, 0);
  const jobTo = estimateJobPart(service, quantity, ESTIMATE_FAR_MILES);

  const breakdown: QuoteResult['breakdown'] = [];
  const notes: string[] = [];

  let from: number;
  let to: number;

  if (service === 'punctureRepair') {
    from = jobFrom;
    to = jobTo;
    breakdown.push({ label: `Repair and travel × ${quantity}, from`, amount: jobFrom });
  } else {
    const tyresFrom = band.low * quantity;
    const tyresTo = band.high * quantity;

    from = tyresFrom + jobFrom;
    to = tyresTo + jobTo;

    breakdown.push({
      label: `${service === 'emergency' ? 'Emergency callout, fitting' : 'Fitting'} and travel × ${quantity}, from`,
      amount: jobFrom,
    });
    breakdown.push({ label: `Lowest-priced tyres × ${quantity}`, amount: tyresFrom });
    breakdown.push({ label: `Highest-priced tyres × ${quantity}`, amount: tyresTo });

    if (looksRunFlat(tyreSize) || aspect <= 40) {
      notes.push('Low-profile / run-flat tyres sit at the upper end of the range.');
    }
    if (service === 'emergency') {
      notes.push(
        `Includes the £${RULES.emergency_priority_fee} emergency priority fee. A fitter is dispatched as soon as one is available.`,
      );
    }
  }

  notes.push(
    `Travel is priced by distance: the lower figure is for an address close to us, the higher one for about ${ESTIMATE_FAR_MILES} miles away.`,
  );
  notes.push('Weekends, bank holidays, bad weather and slow traffic can add to a visit.');

  return {
    service,
    quantity,
    tyreSize,
    from: Math.round(from),
    to: Math.round(to),
    fittingFee: labourPerTyre(service),
    jobFrom,
    currency: 'GBP',
    breakdown,
    notes,
  };
}
