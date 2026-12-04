/**
 * Single source of truth for the prices stated on marketing pages, hero
 * sections, service cards, JSON-LD schemas and SEO metadata.
 *
 * This file does NOT drive booking, checkout or invoice totals: real money
 * comes from the pricing engine in `lib/pricing-engine.ts` and the live tyre
 * catalogue. It holds plain numbers so client pages can import it without
 * pulling the engine into the browser bundle.
 *
 * Every figure here is what the engine charges with its default rules, and
 * `lib/__tests__/public-prices.test.ts` prices real quotes to prove it. If a
 * rule changes, that test fails until this file follows.
 */

export const PUBLIC_PRICES = {
  /** Fitting labour per tyre, at the shop and at the customer's address. */
  fittingPerTyre: 18,
  emergencyFittingPerTyre: 22,
  /** Puncture repair labour per tyre. */
  repairPerTyre: 25,
  emergencyRepairPerTyre: 30,
  /** Travel to the customer: the base fee, the miles it covers, two examples. */
  travelFrom: 24,
  travelBaseMiles: 3,
  travelAt10Miles: 35.9,
  travelAt20Miles: 59.4,
  /** Emergency travel is charged 15% higher. */
  emergencyTravelFrom: 27.6,
  emergencyPriorityFee: 47,
  /** Smallest job, meaning everything except the tyre, for one tyre fitted. */
  mobileJobFrom: 47,
  /** The same for two and for four tyres (the multi-tyre discount is in). */
  twoTyreMobileJobFrom: 58.2,
  fourTyreMobileJobFrom: 87.36,
  emergencyJobFrom: 96.6,
  /** Smallest puncture repair visit. */
  mobileRepairFrom: 49,
  emergencyRepairFrom: 104.6,
  /** Smallest order for fitting at the shop. */
  shopMinimumOrder: 50,
} as const;

/** £18, £96.60: whole pounds without pence, anything else with two places. */
export function gbp(amount: number): string {
  return Number.isInteger(amount) ? `£${amount}` : `£${amount.toFixed(2)}`;
}

/**
 * The upper end of a typical tyre, used only for the `typicalMax` figures
 * below: the upper quartile for 20-inch wheels in the catalogue on
 * 2026-12-04. Most cars sit below it.
 */
const TYPICAL_TYRE_UPPER = 160;

export type ServiceKey = 'fitting' | 'emergency' | 'punctureRepair';

export interface ServicePricingEntry {
  /**
   * The smallest amount charged for this service before the tyre itself, in
   * GBP: one tyre, the nearest distance, a weekday, dry weather, no traffic.
   */
  from: number;
  /**
   * Display string shown on cards / hero. Says "+ tyre price" where the
   * figure does not include the tyre.
   */
  label: string;
  /**
   * One-line clarification, suitable for a small-print footnote underneath
   * the label. Says what the figure is made of.
   */
  disclaimer: string;
  /**
   * A realistic upper figure for one tyre (used for Schema.org
   * `priceSpecification.maxPrice`): the job 20 miles away plus a tyre at the
   * upper end of the typical range. Repair has no tyre in it.
   */
  typicalMax: number;
}

export type ServicePricing = Record<ServiceKey, ServicePricingEntry>;

const P = PUBLIC_PRICES;

export const SERVICE_PRICING: ServicePricing = {
  fitting: {
    from: P.mobileJobFrom,
    label: `Fitting at your address from ${gbp(P.mobileJobFrom)} + tyre price`,
    disclaimer: `${gbp(P.mobileJobFrom)} is the smallest charge for a visit: fitting is ${gbp(P.fittingPerTyre)} per tyre and travel to you starts at ${gbp(P.travelFrom)} and rises with distance. The tyre is charged separately. At our Glasgow shop fitting is ${gbp(P.fittingPerTyre)} per tyre with no travel charge.`,
    typicalMax: Math.round(P.fittingPerTyre + P.travelAt20Miles + TYPICAL_TYRE_UPPER),
  },
  emergency: {
    from: P.emergencyJobFrom,
    label: `Emergency callout from ${gbp(P.emergencyJobFrom)} + tyre price`,
    disclaimer: `${gbp(P.emergencyJobFrom)} is the smallest emergency job: a ${gbp(P.emergencyPriorityFee)} priority fee, fitting at ${gbp(P.emergencyFittingPerTyre)} per tyre and travel from ${gbp(P.emergencyTravelFrom)}, which rises with distance. The tyre is charged separately.`,
    typicalMax: Math.round(
      P.emergencyPriorityFee +
        P.emergencyFittingPerTyre +
        (P.travelAt20Miles * P.emergencyTravelFrom) / P.travelFrom +
        TYPICAL_TYRE_UPPER,
    ),
  },
  punctureRepair: {
    from: P.mobileRepairFrom,
    label: `Repair at your address from ${gbp(P.mobileRepairFrom)}`,
    disclaimer: `A puncture repair is ${gbp(P.repairPerTyre)} and travel to you starts at ${gbp(P.travelFrom)}, rising with distance (subject to the tyre being repairable).`,
    typicalMax: Math.round(P.repairPerTyre + P.travelAt20Miles),
  },
};

/**
 * Site-wide footnote shown next to the "from" price on hero / cards.
 * Keep concise — the link is rendered separately by the consuming component.
 */
export const PRICING_DISCLAIMER =
  'Tyre prices vary by size and brand, and travel rises with distance — see full pricing breakdown';

/** Where the disclaimer link should point. */
export const PRICING_DISCLAIMER_HREF = '/pricing-faq';

/**
 * Returns the display string for a service. Pass `withDisclaimer: true` to
 * append the per-service clarification on a single line.
 */
export function formatPrice(
  service: ServiceKey,
  options: { withDisclaimer?: boolean } = {}
): string {
  const entry = SERVICE_PRICING[service];
  if (options.withDisclaimer) {
    return `${entry.label} — ${entry.disclaimer}`;
  }
  return entry.label;
}

/**
 * The realistic price range string for Schema.org LocalBusiness `priceRange`.
 * Reflects the smallest job through to an emergency fitting of a tyre at the
 * upper end of the typical range.
 */
export const PRICE_RANGE_DISPLAY = `${gbp(
  Math.min(...Object.values(SERVICE_PRICING).map((s) => s.from))
)}–${gbp(Math.max(...Object.values(SERVICE_PRICING).map((s) => s.typicalMax)))}`;
