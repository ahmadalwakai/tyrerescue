import { EMERGENCY_TRAVEL_MULTIPLIER, type PricingRules } from './pricing-engine';
import { calculateTravelFee } from './fitting-location-pricing';
import { EMERGENCY_SURCHARGES, MOBILE_SURCHARGES } from './pricing/weather-modifier';
import { calculateTrafficSurcharge } from './pricing/traffic-modifier';

export interface PricingFaq {
  question: string;
  answer: string;
}

/** £18, £1.70, £35.90: whole pounds without pence, anything else with two places. */
export function money(amount: number): string {
  return Number.isInteger(amount) ? `£${amount}` : `£${amount.toFixed(2)}`;
}

function percent(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

/** How many whole miles the base travel fee covers before it starts to rise. */
function milesCoveredByBaseFee(base: number): number {
  let miles = 0;
  while (miles < 100 && calculateTravelFee(miles + 1) === base) miles += 1;
  return miles;
}

function trafficCap(mode: 'scheduled_mobile' | 'emergency_mobile'): number {
  return calculateTrafficSurcharge({ distanceMiles: 0, durationMinutes: 100_000, mode }).surcharge;
}

/**
 * The pricing FAQ, written from the same rules and functions the quote uses,
 * so the page cannot state a figure the booking flow does not charge.
 */
export function buildPricingFaqs(rules: PricingRules): PricingFaq[] {
  const travelBase = calculateTravelFee(0) ?? 0;
  const coveredMiles = milesCoveredByBaseFee(travelBase);
  const travelAt10 = calculateTravelFee(10) ?? 0;
  const travelAt20 = calculateTravelFee(20) ?? 0;
  const emergencyTravelExtra = Math.round((EMERGENCY_TRAVEL_MULTIPLIER - 1) * 100);

  // Shop and mobile labour are separate rules that hold the same figure today.
  const shopFit =
    rules.shop_fit_labour_per_tyre === rules.mobile_fit_labour_per_tyre
      ? ''
      : `, or ${money(rules.shop_fit_labour_per_tyre)} at our shop`;

  const demand = rules.surge_pricing_enabled
    ? 'At busy times a demand adjustment can also apply to the job, never to the tyre.'
    : 'We do not raise prices when we are busy.';

  return [
    {
      question: 'Why does the tyre fitting price change?',
      answer:
        `Your price is the tyre you choose plus the job. When we come to you, the job depends on how far we travel, the day (weekends and bank holidays cost more), the weather expected for your appointment and live traffic when you ask for the quote. Fitting at our shop has no travel, weather or traffic charge. ${demand}`,
    },
    {
      question: 'Does weather affect the price?',
      answer:
        `Only when we come to you. Going by the forecast for your appointment, a visit costs ${money(MOBILE_SURCHARGES.LIGHT_RAIN)} more in light rain, ${money(MOBILE_SURCHARGES.HEAVY_RAIN)} more in heavy rain and ${money(MOBILE_SURCHARGES.SNOW_ICE)} more in snow or ice. For an emergency callout the figures are ${money(EMERGENCY_SURCHARGES.LIGHT_RAIN)}, ${money(EMERGENCY_SURCHARGES.HEAVY_RAIN)} and ${money(EMERGENCY_SURCHARGES.SNOW_ICE)}. In dry weather there is no weather charge, and fitting at our shop never has one. In severe weather we cannot give a price online; please call us.`,
    },
    {
      question: 'Is emergency tyre fitting more expensive?',
      answer:
        `Yes. An emergency callout adds a ${money(rules.emergency_priority_fee)} priority fee, fitting is ${money(rules.emergency_fit_labour_per_tyre)} per tyre instead of ${money(rules.mobile_fit_labour_per_tyre)}, and travel is charged ${emergencyTravelExtra}% higher. The job, meaning everything except the tyre, is at least ${money(rules.emergency_min_service_subtotal)}. If it can wait, a scheduled visit costs less, and fitting at our shop costs less again.`,
    },
    {
      question: 'How is the price calculated?',
      answer:
        `We start with the price of the tyre and add fitting at ${money(rules.mobile_fit_labour_per_tyre)} per tyre${shopFit} (a puncture repair is ${money(rules.mobile_repair_labour_per_tyre)}). If we come to you we add travel: ${money(travelBase)} covers the first ${coveredMiles} miles and it rises with distance after that, to ${money(travelAt10)} at 10 miles and ${money(travelAt20)} at 20 miles. Weekend, bank holiday, weather and traffic charges are added when they apply. Two, three or four tyres get ${percent(rules.multi_tyre_discount_2)}, ${percent(rules.multi_tyre_discount_3)} or ${percent(rules.multi_tyre_discount_4)} off the fitting charge. The quote shows the tyre price, the price of the job and the total before you enter your details.`,
    },
    {
      question: 'Is there a minimum callout charge?',
      answer:
        `Yes. Travel to your address starts at ${money(travelBase)}, and the job, meaning everything except the tyre, is at least ${money(rules.mobile_min_service_subtotal)} for a scheduled visit and ${money(rules.emergency_min_service_subtotal)} for an emergency. Fitting at our shop has no travel charge; the smallest order there is ${money(rules.minimum_order_total)}.`,
    },
    {
      question: 'Do you charge more at weekends?',
      answer:
        `Yes. A weekend visit to your address costs ${money(rules.mobile_weekend_fee)} more and a bank holiday visit ${money(rules.mobile_bank_holiday_fee)} more. At our shop it is ${money(rules.shop_weekend_fee)} more at weekends and ${money(rules.shop_bank_holiday_fee)} more on bank holidays. Emergency callouts have no weekend charge; on a bank holiday they cost ${money(rules.emergency_bank_holiday_fee)} more. You see the price for the day and time you pick before you book.`,
    },
    {
      question: 'Does traffic affect the price?',
      answer:
        `A little, and only when we come to you. If live traffic makes the drive slower than normal when you ask for your quote, a traffic charge is added. It is usually a few pounds and never more than ${money(trafficCap('scheduled_mobile'))} (${money(trafficCap('emergency_mobile'))} for an emergency). This is why the same job can be priced slightly differently a few minutes apart.`,
    },
    {
      question: 'Can I get a quote before booking?',
      answer:
        `Yes. The online booking shows the tyre price, the price of the job and the total before you enter your details or pay. A quote is held for ${rules.quote_expiry_minutes} minutes. After that you can ask for a new one, and it can differ slightly with traffic and weather.`,
    },
    {
      question: 'Are your prices competitive with garages?',
      answer:
        'A visit to your address costs more than driving to a garage, because a fitter and a van come to you. What you save is the trip, the wait and any recovery. If price matters most, choose fitting at our Glasgow shop when you book: it has no travel charge. Either way you see the tyre price and the total before you pay, so you can compare with any other quote.',
    },
    {
      question: 'Do prices include VAT?',
      answer:
        'Prices are shown in GBP and VAT is not added separately. You can download an invoice after payment.',
    },
    {
      question: 'What if the price changes after I book?',
      answer:
        'Once you confirm and pay, your price is locked. We will never ask for more on arrival. If we discover an issue that needs additional work (e.g. a corroded valve), we will explain the cost and get your approval before proceeding.',
    },
  ];
}
