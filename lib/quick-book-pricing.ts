import { and, asc, desc, eq, isNotNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bankHolidays, pricingRules, tyreCatalogue, tyreProducts } from '@/lib/db/schema';
import {
  calculatePricing,
  parsePricingRules,
  resolveMode,
  type PricingContext,
  type PricingBreakdown,
  type TyreSelection,
} from '@/lib/pricing-engine';
import { normalizeTyreSize } from '@/lib/inventory/tyre-size';
import { classifyTyre, pickEmergencyTyre } from '@/lib/budget-inventory';
import type { WeatherPricingContext } from '@/lib/weather';
import { calculateWeatherSurcharge } from '@/lib/pricing/weather-modifier';
import { calculateTrafficSurcharge } from '@/lib/pricing/traffic-modifier';
import {
  FITTING_LOCATION_MANUAL_QUOTE_ERROR,
  normalizeMobileAutoPricingMaxMiles,
} from '@/lib/fitting-location-pricing';

export type QuickBookServiceType = 'fit' | 'repair' | 'assess' | 'locking_nut';

export interface QuickBookTyreSnapshot {
  productId: string;
  unitPrice: number | null;
  brand: string | null;
  pattern: string | null;
  sizeDisplay: string | null;
}

export interface QuickBookTyreLineInput {
  id?: string | null;
  size: string | null;
  quantity: number;
  axle?: string | null;
  loadIndex?: string | null;
  speedIndex?: string | null;
  runFlat?: boolean | null;
  xl?: boolean | null;
  commercial?: boolean | null;
  brand?: string | null;
  pattern?: string | null;
  season?: string | null;
  source?: string | null;
  price?: number | null;
}

export interface QuickBookTyreLineSelection extends QuickBookTyreSnapshot {
  id: string;
  requestedSize: string | null;
  normalizedSize: string | null;
  quantity: number;
  service: QuickBookServiceType;
  axle?: string | null;
  loadIndex?: string | null;
  speedIndex?: string | null;
  runFlat?: boolean | null;
  xl?: boolean | null;
  commercial?: boolean | null;
  season?: string | null;
  source?: string | null;
}

export interface QuickBookPricingInput {
  serviceType: QuickBookServiceType;
  tyreSize: string | null;
  tyreCount: number;
  tyreLines?: QuickBookTyreLineInput[] | null;
  distanceMiles: number;
  bookingDate?: Date;
  selectedTyreSnapshot?: QuickBookTyreSnapshot | null;
  selectedTyreSnapshots?: QuickBookTyreLineSelection[] | null;
  resolveTyreFromSize?: boolean;
  requireTyreForFit?: boolean;
  fittingLocation?: 'shop' | 'mobile';
  pricingContext?: PricingContext;
  durationMinutes?: number | null;
  weatherContext?: WeatherPricingContext | null;
  adminDistanceLimitMiles?: number;
  adminAdjustmentAmount?: number;
  adminAdjustmentReason?: string | null;
}

export interface QuickBookPricingResult {
  breakdown: PricingBreakdown;
  tyreSelections: TyreSelection[];
  normalizedTyreSize: string | null;
  selectedTyreSnapshot: QuickBookTyreSnapshot | null;
  tyreLineSelections: QuickBookTyreLineSelection[];
}

export class QuickBookPricingError extends Error {
  status: number;
  /** 'NO_TYRE': no priced tyre on sale for the size at all. */
  code: 'NO_TYRE' | null;

  constructor(message: string, status = 400, code: 'NO_TYRE' | null = null) {
    super(message);
    this.name = 'QuickBookPricingError';
    this.status = status;
    this.code = code;
  }
}

export function resolveQuickBookBookingType(pricingContext: PricingContext): 'emergency' | 'scheduled' {
  if (
    pricingContext === 'emergency_mobile_fitting' ||
    pricingContext === 'admin_quick_book' ||
    pricingContext === 'assisted_chat'
  ) {
    return 'emergency';
  }

  return 'scheduled';
}

export function extractQuickBookTyreSnapshot(raw: {
  selectedTyreProductId?: string | null;
  selectedTyreUnitPrice?: string | number | null;
  selectedTyreBrand?: string | null;
  selectedTyrePattern?: string | null;
  tyreSize?: string | null;
  selectedTyreSizeDisplay?: string | null;
}): QuickBookTyreSnapshot | null {
  if (!raw.selectedTyreProductId) return null;

  const parsedPrice =
    raw.selectedTyreUnitPrice === null || raw.selectedTyreUnitPrice === undefined
      ? null
      : Number(raw.selectedTyreUnitPrice);

  return {
    productId: raw.selectedTyreProductId,
    unitPrice: Number.isFinite(parsedPrice as number) ? parsedPrice : null,
    brand: raw.selectedTyreBrand ?? null,
    pattern: raw.selectedTyrePattern ?? null,
    sizeDisplay: raw.selectedTyreSizeDisplay ?? raw.tyreSize ?? null,
  };
}

async function resolveSellableTyreBySize(tyreSize: string): Promise<QuickBookTyreSnapshot | null> {
  const normalizedSize = normalizeTyreSize(tyreSize);

  const [product] = await db
    .select({
      id: tyreProducts.id,
      priceNew: tyreProducts.priceNew,
      brand: tyreProducts.brand,
      pattern: tyreProducts.pattern,
      sizeDisplay: tyreProducts.sizeDisplay,
    })
    .from(tyreProducts)
    .where(
      and(
        eq(tyreProducts.sizeDisplay, normalizedSize),
        eq(tyreProducts.availableNew, true),
        isNotNull(tyreProducts.priceNew),
      ),
    )
    .orderBy(
      desc(tyreProducts.featured),
      desc(tyreProducts.isLocalStock),
      desc(tyreProducts.stockNew),
      asc(tyreProducts.priceNew),
    )
    .limit(1);

  if (!product) return null;

  const unitPrice = Number(product.priceNew);
  if (!Number.isFinite(unitPrice)) return null;

  return {
    productId: product.id,
    unitPrice,
    brand: product.brand,
    pattern: product.pattern,
    sizeDisplay: product.sizeDisplay,
  };
}

/**
 * The tyre an emergency job is quoted with when the admin gives only a size.
 *
 * Emergency callouts are budget first (owner's rule, 2026-12-01). When a
 * budget tyre is on the shelf it is the one quoted: the cheapest that covers
 * the whole job, or else the cheapest held at all. The rule is not repeated here: classifyTyre
 * and pickEmergencyTyre in lib/budget-inventory.ts decide it, as they do for
 * the public booking wizard. Before this, a size that also held a featured or
 * better-stocked mid-range or premium tyre was quoted with that one.
 *
 * Stock is what is on the shelf, as the size search in the admin apps counts
 * it. Live web-quote holds are not taken off, so a customer who started online
 * and then phones is not turned down over their own quote.
 *
 * When no budget tyre qualifies the quote is not refused: the size is priced
 * with the tyre the automatic pick has always used. The admin on the phone is
 * the check the wizard does not have. The stock count is not reliable enough
 * yet to turn a stranded caller away on, about one size in six holds no tyre
 * marked budget at all (2026-12-13), and a refusal here would also stop an
 * emergency location link from being created.
 *
 * Returns null only when the size is not sold at all, which the caller
 * reports as before.
 */
async function resolveEmergencyTyreBySize(
  tyreSize: string,
  quantity: number,
): Promise<QuickBookTyreSnapshot | null> {
  const normalizedSize = normalizeTyreSize(tyreSize);

  const products = await db
    .select({
      id: tyreProducts.id,
      priceNew: tyreProducts.priceNew,
      brand: tyreProducts.brand,
      pattern: tyreProducts.pattern,
      sizeDisplay: tyreProducts.sizeDisplay,
      season: tyreProducts.season,
      stockNew: tyreProducts.stockNew,
      isLocalStock: tyreProducts.isLocalStock,
      tier: tyreCatalogue.tier,
    })
    .from(tyreProducts)
    .leftJoin(tyreCatalogue, eq(tyreCatalogue.id, tyreProducts.catalogueId))
    .where(
      and(
        eq(tyreProducts.sizeDisplay, normalizedSize),
        eq(tyreProducts.availableNew, true),
        isNotNull(tyreProducts.priceNew),
      ),
    );

  if (products.length === 0) return null;

  const candidates = products.map((product) => {
    const unitPrice = Number(product.priceNew);
    const stockNew = product.stockNew ?? 0;
    return {
      ...product,
      priceNew: Number.isFinite(unitPrice) ? unitPrice : null,
      stockNew,
      isOrderOnly: classifyTyre(product.sizeDisplay, stockNew, product.season, product.tier).isSpecialOrder,
    };
  });
  // A budget tyre that covers the whole job first. Failing that, a budget tyre
  // the shelf holds at all: the count may be behind, and one budget tyre short
  // is no reason to quote a dearer type for the whole job.
  const tyre = pickEmergencyTyre(candidates, quantity)
    ?? (quantity > 1 ? pickEmergencyTyre(candidates, 1) : null);

  if (!tyre) {
    console.warn('[quick-book] emergency priced without a budget tyre in stock', {
      size: normalizedSize,
      quantity,
    });
    return resolveSellableTyreBySize(normalizedSize);
  }

  return {
    productId: tyre.id,
    unitPrice: tyre.priceNew,
    brand: tyre.brand,
    pattern: tyre.pattern,
    sizeDisplay: tyre.sizeDisplay,
  };
}

function normalizeLineQuantity(quantity: unknown): number {
  return Math.max(1, Math.min(10, Math.round(Number(quantity) || 1)));
}

function cleanOptionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function cleanOptionalBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function inputTyreLines(input: QuickBookPricingInput): QuickBookTyreLineInput[] {
  const explicit = Array.isArray(input.tyreLines)
    ? input.tyreLines.filter((line) => line?.size?.trim())
    : [];

  if (explicit.length > 0) {
    return explicit.map((line, index) => ({
      id: line.id || `tyre-${index + 1}`,
      size: line.size?.trim() || null,
      quantity: normalizeLineQuantity(line.quantity),
      axle: cleanOptionalText(line.axle),
      loadIndex: cleanOptionalText(line.loadIndex),
      speedIndex: cleanOptionalText(line.speedIndex),
      runFlat: cleanOptionalBoolean(line.runFlat),
      xl: cleanOptionalBoolean(line.xl),
      commercial: cleanOptionalBoolean(line.commercial),
      brand: line.brand ?? null,
      pattern: line.pattern ?? null,
      season: line.season ?? null,
      source: line.source ?? null,
      price: typeof line.price === 'number' && Number.isFinite(line.price) ? line.price : null,
    }));
  }

  if (input.tyreSize?.trim()) {
    return [
      {
        id: 'tyre-1',
        size: input.tyreSize.trim(),
        quantity: normalizeLineQuantity(input.tyreCount),
      },
    ];
  }

  return [];
}

/**
 * Stored tyre lines as pricing input, to price the same tyres again when only
 * the distance or the timing has changed. Pass the lines as
 * `selectedTyreSnapshots` too, with `resolveTyreFromSize: false`.
 */
export function tyreLineInputsFromSelections(lines: QuickBookTyreLineSelection[]): QuickBookTyreLineInput[] {
  return lines.map((line, index) => ({
    id: line.id || `tyre-${index + 1}`,
    size: line.normalizedSize ?? line.sizeDisplay ?? line.requestedSize,
    quantity: line.quantity,
    axle: line.axle ?? null,
    loadIndex: line.loadIndex ?? null,
    speedIndex: line.speedIndex ?? null,
    runFlat: line.runFlat ?? null,
    xl: line.xl ?? null,
    commercial: line.commercial ?? null,
    brand: line.brand,
    pattern: line.pattern,
    season: line.season ?? null,
    source: line.source ?? null,
    price: line.unitPrice,
  }));
}

export function extractQuickBookTyreLineSelections(raw: {
  priceBreakdown?: unknown;
}): QuickBookTyreLineSelection[] {
  const breakdown = raw.priceBreakdown && typeof raw.priceBreakdown === 'object'
    ? raw.priceBreakdown as { tyreLines?: unknown }
    : null;
  const lines = Array.isArray(breakdown?.tyreLines) ? breakdown.tyreLines : [];
  return lines.flatMap((line, index) => {
    if (!line || typeof line !== 'object') return [];
    const value = line as Partial<QuickBookTyreLineSelection>;
    if (!value.productId) return [];
    const unitPrice = Number(value.unitPrice);
    return [{
      id: typeof value.id === 'string' && value.id.trim() ? value.id : `tyre-${index + 1}`,
      productId: value.productId,
      unitPrice: Number.isFinite(unitPrice) ? unitPrice : null,
      brand: value.brand ?? null,
      pattern: value.pattern ?? null,
      sizeDisplay: value.sizeDisplay ?? value.normalizedSize ?? value.requestedSize ?? null,
      requestedSize: value.requestedSize ?? value.sizeDisplay ?? null,
      normalizedSize: value.normalizedSize ?? value.sizeDisplay ?? null,
      quantity: normalizeLineQuantity(value.quantity),
      axle: cleanOptionalText(value.axle),
      loadIndex: cleanOptionalText(value.loadIndex),
      speedIndex: cleanOptionalText(value.speedIndex),
      runFlat: cleanOptionalBoolean(value.runFlat),
      xl: cleanOptionalBoolean(value.xl),
      commercial: cleanOptionalBoolean(value.commercial),
      season: cleanOptionalText(value.season),
      source: cleanOptionalText(value.source),
      service:
        value.service === 'repair' || value.service === 'assess' || value.service === 'locking_nut'
          ? value.service
          : 'fit',
    }];
  });
}

function applyAdminAdjustment(
  baseBreakdown: PricingBreakdown,
  adjustmentAmount: number,
  _adjustmentReason: string | null | undefined,
): PricingBreakdown {
  const breakdown: PricingBreakdown = {
    ...baseBreakdown,
    lineItems: baseBreakdown.lineItems.map((line) => ({ ...line })),
  };

  const normalizedAdjustment = Math.round(adjustmentAmount * 100) / 100;

  breakdown.lineItems = breakdown.lineItems.filter((line) => {
    return line.label !== 'Admin adjustment' && !line.label.startsWith('Admin adjustment - ');
  });

  if (normalizedAdjustment !== 0) {
    const adjustmentReason = _adjustmentReason?.trim();
    const adjustmentLine = {
      label: adjustmentReason ? `Admin adjustment - ${adjustmentReason}` : 'Admin adjustment',
      amount: normalizedAdjustment,
      type: normalizedAdjustment >= 0 ? 'surcharge' as const : 'discount' as const,
      code: 'ADMIN_ADJUSTMENT' as const,
    };
    const subtotalIndex = breakdown.lineItems.findIndex((line) => line.type === 'subtotal');
    const insertIndex = subtotalIndex >= 0 ? subtotalIndex : breakdown.lineItems.length;
    breakdown.lineItems.splice(insertIndex, 0, adjustmentLine);

    breakdown.subtotal = Math.round((breakdown.subtotal + normalizedAdjustment) * 100) / 100;
    breakdown.total = Math.round((breakdown.total + normalizedAdjustment) * 100) / 100;
    breakdown.totalPrice = breakdown.total;
    breakdown.adminAdjustmentAmount = normalizedAdjustment;
    breakdown.adminAdjustmentReason = adjustmentReason || null;

    if (normalizedAdjustment >= 0) {
      breakdown.totalSurcharges = Math.round((breakdown.totalSurcharges + normalizedAdjustment) * 100) / 100;
    } else {
      breakdown.discountAmount = Math.round((breakdown.discountAmount + Math.abs(normalizedAdjustment)) * 100) / 100;
    }
  }

  for (const line of breakdown.lineItems) {
    if (line.type === 'subtotal') line.amount = breakdown.subtotal;
    if (line.type === 'total') line.amount = breakdown.total;
  }

  return breakdown;
}

function calculateQuickBookWeatherModifier(
  weatherContext: WeatherPricingContext | null | undefined,
  mode: import('@/lib/pricing/weather-modifier').PricingMode,
) {
  if (!weatherContext) {
    return calculateWeatherSurcharge({ mode });
  }

  return calculateWeatherSurcharge({
    condition: weatherContext.conditionLabel,
    severity: weatherContext.weatherReason,
    precipitationMm: weatherContext.precipitationIntensity,
    windMph: weatherContext.windSpeed * 2.23694,
    temperatureC: weatherContext.temperature,
    mode,
  });
}

export async function calculateQuickBookPricing(
  input: QuickBookPricingInput
): Promise<QuickBookPricingResult> {
  const bookingDate = input.bookingDate ?? new Date();
  const pricingContext = input.pricingContext ?? 'admin_quick_book';
  const fittingLocation = input.fittingLocation ?? 'mobile';
  const tyreLineInputs = inputTyreLines(input);
  const normalizedTyreSize = tyreLineInputs[0]?.size?.trim() ? normalizeTyreSize(tyreLineInputs[0].size) : null;
  const shouldResolveTyreProduct = input.serviceType === 'fit';
  const resolveTyreFromSize = shouldResolveTyreProduct && input.resolveTyreFromSize !== false;
  const requireTyreForFit = input.requireTyreForFit ?? false;

  const bookingType = resolveQuickBookBookingType(pricingContext);
  const mode = resolveMode({ pricingContext, fittingLocation, bookingType });

  const seededSelections = !shouldResolveTyreProduct
    ? []
    : input.selectedTyreSnapshots?.length
    ? input.selectedTyreSnapshots
    : input.selectedTyreSnapshot
    ? [{
        id: 'tyre-1',
        ...input.selectedTyreSnapshot,
        requestedSize: input.tyreSize,
        normalizedSize: normalizedTyreSize,
        quantity: normalizeLineQuantity(input.tyreCount),
        service: input.serviceType,
      }]
    : [];

  // A budget tyre is only picked for an emergency when the shelf holds every
  // tyre of that size the job needs, so lines that share a size are counted
  // together.
  const quantityBySize = new Map<string, number>();
  for (const line of tyreLineInputs) {
    const size = line.size?.trim() ? normalizeTyreSize(line.size) : null;
    if (size) quantityBySize.set(size, (quantityBySize.get(size) ?? 0) + line.quantity);
  }

  const tyreLineSelections: QuickBookTyreLineSelection[] = [];
  for (let index = 0; index < tyreLineInputs.length; index += 1) {
    const line = tyreLineInputs[index];
    const normalizedSize = line.size?.trim() ? normalizeTyreSize(line.size) : null;
    let selectedTyreSnapshot: QuickBookTyreSnapshot | null = seededSelections[index] ?? null;

    if (resolveTyreFromSize && normalizedSize) {
      // Only this automatic pick is budget first for an emergency. A tyre the
      // admin chose (passed in with resolveTyreFromSize off) is priced as given.
      const resolved = bookingType === 'emergency'
        ? await resolveEmergencyTyreBySize(normalizedSize, quantityBySize.get(normalizedSize) ?? line.quantity)
        : await resolveSellableTyreBySize(normalizedSize);
      if (resolved) {
        selectedTyreSnapshot = resolved;
      } else if (input.serviceType === 'fit' && requireTyreForFit) {
        throw new QuickBookPricingError(`No active tyre product found for ${normalizedSize}`, 400, 'NO_TYRE');
      }
    }

    if (input.serviceType === 'fit' && requireTyreForFit && !selectedTyreSnapshot) {
      throw new QuickBookPricingError(`No active tyre product found for ${normalizedSize ?? 'this size'}`, 400, 'NO_TYRE');
    }

    if (selectedTyreSnapshot && selectedTyreSnapshot.unitPrice == null) {
      throw new QuickBookPricingError('Selected tyre product is missing a price snapshot', 400);
    }

    if (selectedTyreSnapshot) {
      tyreLineSelections.push({
        id: line.id || `tyre-${index + 1}`,
        productId: selectedTyreSnapshot.productId,
        unitPrice: selectedTyreSnapshot.unitPrice,
        brand: selectedTyreSnapshot.brand ?? line.brand ?? null,
        pattern: selectedTyreSnapshot.pattern ?? line.pattern ?? null,
        sizeDisplay: selectedTyreSnapshot.sizeDisplay ?? normalizedSize,
        requestedSize: line.size ?? null,
        normalizedSize,
        quantity: line.quantity,
        service: input.serviceType,
        axle: line.axle ?? null,
        loadIndex: line.loadIndex ?? null,
        speedIndex: line.speedIndex ?? null,
        runFlat: line.runFlat ?? null,
        xl: line.xl ?? null,
        commercial: line.commercial ?? null,
        season: line.season ?? null,
        source: line.source ?? null,
      });
    }
  }

  const selectedTyreSnapshot = tyreLineSelections[0] ?? null;

  const tyreSelections: TyreSelection[] = shouldResolveTyreProduct
    ? tyreLineSelections.map((line) => ({
        tyreId: line.productId,
        quantity: line.quantity,
        unitPrice: line.unitPrice ?? 0,
        service: line.service,
      }))
    : [];
  const totalTyreQuantity =
    tyreLineInputs.reduce((sum, line) => sum + line.quantity, 0) || normalizeLineQuantity(input.tyreCount);

  const [rulesRows, holidayRows] = await Promise.all([
    db.select().from(pricingRules),
    db
      .select({ id: bankHolidays.id })
      .from(bankHolidays)
      .where(eq(bankHolidays.date, bookingDate.toISOString().split('T')[0]))
      .limit(1),
  ]);

  const rules = parsePricingRules(rulesRows.map((row) => ({ key: row.key, value: row.value })));
  const weatherModifier = calculateQuickBookWeatherModifier(input.weatherContext, mode);
  const trafficModifier = calculateTrafficSurcharge({
    distanceMiles: input.distanceMiles,
    durationMinutes: input.durationMinutes ?? null,
    mode,
  });

  const breakdown = calculatePricing(
    {
      tyreSelections,
      distanceMiles: input.distanceMiles,
      bookingType,
      pricingContext,
      mode,
      bookingDate,
      isBankHoliday: holidayRows.length > 0,
      serviceType: input.serviceType,
      tyreQuantity: totalTyreQuantity,
      fittingLocation,
      weatherSurcharge: weatherModifier.surcharge,
      weatherSurchargeCode: weatherModifier.code,
      weatherManualQuoteRequired: weatherModifier.manualQuoteRequired,
      trafficSurcharge: trafficModifier.surcharge,
      trafficSurchargeCode: trafficModifier.code,
      trafficDelayMinutes: trafficModifier.delayMinutes,
      maxAutoPricingMiles: input.adminDistanceLimitMiles,
    },
    rules,
    true,
  );

  if (!breakdown.isValid) {
    if (breakdown.error === 'WEATHER_MANUAL_QUOTE_REQUIRED') {
      throw new QuickBookPricingError('Current weather conditions need a manual quote.', 422);
    }
    if (breakdown.error === FITTING_LOCATION_MANUAL_QUOTE_ERROR) {
      const maxMiles = normalizeMobileAutoPricingMaxMiles(input.adminDistanceLimitMiles);
      throw new QuickBookPricingError(
        `This fitting location is over ${maxMiles} miles away and needs a manual quote.`,
        422,
      );
    }
    if (breakdown.error === 'FITTING_LOCATION_INVALID_DISTANCE') {
      throw new QuickBookPricingError(
        'Unable to calculate fitting-at-location price because the service distance is invalid.',
        400,
      );
    }
    throw new QuickBookPricingError(`Pricing error: ${breakdown.error ?? 'Invalid pricing result'}`, 400);
  }

  const adjustedBreakdown = applyAdminAdjustment(
    breakdown,
    input.adminAdjustmentAmount ?? 0,
    input.adminAdjustmentReason,
  );

  return {
    breakdown: adjustedBreakdown,
    tyreSelections,
    normalizedTyreSize,
    selectedTyreSnapshot,
    tyreLineSelections,
  };
}
