/**
 * Booking Wizard Types
 * 
 * Shared type definitions for the booking wizard components.
 */

import type { PricingBreakdown } from '@/lib/pricing-engine';
import { parseTyreSize } from '@/lib/inventory/tyre-size';
import { parseTyreSizeInput } from '@/lib/tyre-size-input';

export type { PricingBreakdown };

export type BookingType = 'emergency' | 'scheduled';
export type ServiceType = 'repair' | 'fit' | 'both' | 'assess';
export type FittingLocation = 'shop' | 'mobile';

/** Where shop fittings happen, as printed on the home page. */
export const SHOP_ADDRESS_SHORT = '10 Gateside St, Glasgow G31 1PD';
export type ConditionAssessment = 'repair' | 'replacement' | 'not_sure';

export interface TyreSize {
  width: string;
  aspect: string;
  rim: string;
  /**
   * True when the customer gave a van size, the kind marked with a C after the
   * rim ("195/75 R16C"). The three fields above stay digits only. Left out for
   * a car size and in any draft saved before this field existed.
   */
  commercial?: boolean;
}

export interface SelectedTyre {
  tyreId: string;
  brand: string;
  pattern: string;
  sizeDisplay: string;
  quantity: number;
  unitPrice: number;
  service: 'fit' | 'repair' | 'assess';
  requiresTpms?: boolean;
  isPreOrder?: boolean;
  orderConfirmed?: boolean;
}

export interface WizardState {
  // Step 1: Service Type
  bookingType: BookingType | null;
  
  // Step 2: Location
  address: string;
  lat: number | null;
  lng: number | null;
  distanceMiles: number | null;
  
  // Step 3: Tyre Details
  vehicleReg: string;
  vehicleMake: string;
  vehicleModel: string;
  tyreSize: TyreSize;
  conditionAssessment: ConditionAssessment | null;
  tyrePhotoUrl: string | null;
  lockingNutStatus: 'has_key' | 'no_key' | 'standard' | null;
  quantity: number;
  
  // Step 4: Tyre Selection (cart)
  selectedTyres: SelectedTyre[];
  serviceType: ServiceType | null;
  
  // Step 5: Schedule (for scheduled bookings)
  scheduledDate: string | null;
  scheduledTime: string | null;
  slotId: string | null;
  fittingLocation: FittingLocation | null;
  
  // Step 6: Pricing
  quoteId: string | null;
  breakdown: PricingBreakdown | null;
  quoteExpiresAt: string | null;
  /** One-off message shown on the quote step (e.g. after an automatic refresh). */
  quoteNotice: string | null;
  /**
   * The most recent quote this visitor was given, kept after `quoteId` is
   * cleared by going back. Sent with the next quote request so the server can
   * drop that quote's stock hold instead of counting it against them.
   */
  lastQuoteId?: string | null;
  /** One-off message shown on the schedule step, e.g. why the customer was sent back. */
  scheduleNotice?: string | null;
  
  // Step 7: Customer Details
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  createAccount: boolean;
  
  // Emergency eligibility (after location check)
  emergencyEta: number | null;          // legacy single ETA (kept for compat)
  emergencyEtaMin: number | null;       // min range minutes
  emergencyEtaMax: number | null;       // max range minutes
  emergencyEtaLabel: string | null;     // human label e.g. "30–45 min"
  nearestDriverId: string | null;
  nearestDriverName: string | null;
  nearestDriverLat: number | null;
  nearestDriverLng: number | null;

  // Order fulfillment (for special-order / non-budget tyres)
  fulfillmentOption: 'delivery' | 'fitting' | null;

  // Step 8: Payment
  bookingId: string | null;
  refNumber: string | null;
  stripeClientSecret: string | null;
}

export const initialWizardState: WizardState = {
  bookingType: null,
  address: '',
  lat: null,
  lng: null,
  distanceMiles: null,
  vehicleReg: '',
  vehicleMake: '',
  vehicleModel: '',
  tyreSize: { width: '', aspect: '', rim: '' },
  conditionAssessment: null,
  tyrePhotoUrl: null,
  lockingNutStatus: 'standard',
  quantity: 1,
  selectedTyres: [],
  serviceType: null,
  scheduledDate: null,
  scheduledTime: null,
  slotId: null,
  fittingLocation: null,
  quoteId: null,
  breakdown: null,
  quoteExpiresAt: null,
  quoteNotice: null,
  scheduleNotice: null,
  customerName: '',
  customerEmail: '',
  customerPhone: '',
  createAccount: false,
  emergencyEta: null,
  emergencyEtaMin: null,
  emergencyEtaMax: null,
  emergencyEtaLabel: null,
  nearestDriverId: null,
  nearestDriverName: null,
  nearestDriverLat: null,
  nearestDriverLng: null,
  fulfillmentOption: null,
  bookingId: null,
  refNumber: null,
  stripeClientSecret: null,
};

// ── Cart helpers ──

export function addToCart(
  cart: SelectedTyre[],
  tyre: Omit<SelectedTyre, 'quantity'>,
  qty = 1,
): SelectedTyre[] {
  const existing = cart.find((t) => t.tyreId === tyre.tyreId);
  if (existing) {
    return cart.map((t) =>
      t.tyreId === tyre.tyreId
        ? { ...t, quantity: Math.min(t.quantity + qty, 4) }
        : t,
    );
  }
  const totalItems = cart.reduce((s, t) => s + t.quantity, 0);
  if (totalItems + qty > 4) return cart;
  return [...cart, { ...tyre, quantity: qty }];
}

export function removeFromCart(cart: SelectedTyre[], tyreId: string): SelectedTyre[] {
  return cart.filter((t) => t.tyreId !== tyreId);
}

export function updateCartQuantity(
  cart: SelectedTyre[],
  tyreId: string,
  quantity: number,
): SelectedTyre[] {
  if (quantity <= 0) return removeFromCart(cart, tyreId);
  const otherTotal = cart
    .filter((t) => t.tyreId !== tyreId)
    .reduce((s, t) => s + t.quantity, 0);
  const clamped = Math.min(quantity, 4 - otherTotal);
  if (clamped <= 0) return cart;
  return cart.map((t) => (t.tyreId === tyreId ? { ...t, quantity: clamped } : t));
}

export function cartTotal(cart: SelectedTyre[]): number {
  return cart.reduce((sum, t) => sum + t.unitPrice * t.quantity, 0);
}

export function cartItemCount(cart: SelectedTyre[]): number {
  return cart.reduce((sum, t) => sum + t.quantity, 0);
}

/** Shown on the schedule step after a chosen slot turned out to be full. */
export const SLOT_TAKEN_NOTICE = 'That time has just been taken. Please choose another time and we will price it again.';

export function clampTyreQuantity(quantity: number): number {
  if (!Number.isFinite(quantity)) return 1;
  return Math.min(4, Math.max(1, Math.trunc(quantity)));
}

export function usesTyreDetailQuantity(
  bookingType: BookingType | null,
  condition: ConditionAssessment | null,
): boolean {
  return condition === 'repair' || bookingType === 'emergency';
}

export function resolveTyreDetailQuantity(
  bookingType: BookingType | null,
  condition: ConditionAssessment | null,
  quantity: number,
): number {
  return usesTyreDetailQuantity(bookingType, condition)
    ? clampTyreQuantity(quantity)
    : 1;
}

/**
 * What still stops the tyre details step, as a sentence for the customer, or
 * null when they can continue. A puncture repair is priced without the tyre
 * size, so it may be left blank there (a stranded driver often cannot read the
 * sidewall); a replacement or assessment needs it to find a tyre.
 */
export function tyreDetailsBlocker(
  size: TyreSize,
  condition: ConditionAssessment | null,
): string | null {
  const width = size.width.trim();
  const aspect = size.aspect.trim();
  const rim = size.rim.trim();
  const complete = width.length >= 3 && aspect.length >= 2 && rim.length >= 2;
  const blank = !width && !aspect && !rim;

  if (condition === null) {
    return complete
      ? 'Choose what your tyres need to continue.'
      : 'Choose what your tyres need to continue. For a replacement we also need your tyre size.';
  }
  if (complete) return null;
  if (condition === 'repair') {
    return blank ? null : 'Finish the tyre size, or clear it to continue without one.';
  }
  return 'Enter your tyre size to continue. It is printed on the side of the tyre, for example 205/55 R16.';
}

/** The three boxes the tyre details step takes a size in. */
export type TyreSizeBox = 'width' | 'aspect' | 'rim';

const TYRE_SIZE_BOX_DIGITS: Record<TyreSizeBox, number> = { width: 3, aspect: 2, rim: 2 };

/**
 * A size picked from stock ("205/55/R16", "195/75/R16C") as the three boxes
 * hold it: digits in each box, and the van flag for a C size. Null for a label
 * the boxes cannot hold: one that cannot be read, or a size with no profile
 * such as "155/R13".
 */
export function tyreSizeFromLabel(label: string): TyreSize | null {
  const read = parseTyreSizeInput(label);
  const parsed = parseTyreSize(read.ok ? read.size : label);
  if (!parsed.valid || parsed.size.aspect < 10) return null;
  const { width, aspect, rim, isCommercial } = parsed.size;
  const size: TyreSize = { width: String(width), aspect: String(aspect), rim: String(rim) };
  return isCommercial ? { ...size, commercial: true } : size;
}

/**
 * A size box edited by hand: digits only, as many as the box holds.
 *
 * The van flag belongs to the rim box, which shows it as the C after its number
 * (see tyreSizeBoxText). Correcting the width or the profile keeps it, so a van
 * is never quoted a car tyre because of a fixed typo. Editing the rim keeps it
 * only while a C still follows the number.
 */
export function editTyreSizeBox(size: TyreSize, box: TyreSizeBox, typed: string): TyreSize {
  const next: TyreSize = { width: size.width, aspect: size.aspect, rim: size.rim };
  next[box] = typed.replace(/\D/g, '').slice(0, TYRE_SIZE_BOX_DIGITS[box]);
  const isVan = box === 'rim' ? /\d\s*C/i.test(typed) : size.commercial === true;
  return isVan ? { ...next, commercial: true } : next;
}

/** What a size box shows. The rim box carries the C of a van size. */
export function tyreSizeBoxText(size: TyreSize, box: TyreSizeBox): string {
  return box === 'rim' && size.commercial === true && size.rim ? `${size.rim}C` : size[box];
}

/** "195/75/R16C", the way stock is labelled, or null until all three boxes have something in them. */
export function tyreSizeText(size: TyreSize): string | null {
  if (!size.width || !size.aspect || !size.rim) return null;
  return `${size.width}/${size.aspect}/R${size.rim}${size.commercial === true ? 'C' : ''}`;
}

/** The same tyre: the same three numbers and the same van flag. */
export function isSameTyreSize(a: TyreSize, b: TyreSize): boolean {
  return (
    a.width === b.width &&
    a.aspect === b.aspect &&
    a.rim === b.rim &&
    (a.commercial === true) === (b.commercial === true)
  );
}

export type WizardStep = 
  | 'service-type'
  | 'location'
  | 'eligibility'
  | 'tyre-details'
  | 'tyre-selection'
  | 'schedule'
  | 'pricing'
  | 'customer-details'
  | 'payment';

export interface StepConfig {
  key: WizardStep;
  number: number;
  name: string;
  isOptional?: boolean;
}

/**
 * Emergency flow: dispatch-first — get a driver out ASAP.
 * Light triage, no appointment picking, eligibility check after location.
 */
const EMERGENCY_STEPS: StepConfig[] = [
  { key: 'service-type', number: 1, name: 'Service Type' },
  { key: 'location', number: 2, name: 'Location' },
  { key: 'eligibility', number: 3, name: 'Availability' },
  { key: 'tyre-details', number: 4, name: 'Tyre Details' },
  { key: 'pricing', number: 5, name: 'Quote' },
  { key: 'customer-details', number: 6, name: 'Your Details' },
  { key: 'payment', number: 7, name: 'Payment' },
];

/**
 * Scheduled flow: appointment-first — customer picks a slot.
 * Full triage, tyre selection (for fit/both), schedule before quote.
 */
const SCHEDULED_STEPS: StepConfig[] = [
  { key: 'service-type', number: 1, name: 'Service Type' },
  { key: 'location', number: 2, name: 'Location' },
  { key: 'tyre-details', number: 3, name: 'Tyre Details' },
  { key: 'tyre-selection', number: 4, name: 'Select Tyres' },
  { key: 'schedule', number: 5, name: 'Schedule' },
  { key: 'pricing', number: 6, name: 'Quote' },
  { key: 'customer-details', number: 7, name: 'Your Details' },
  { key: 'payment', number: 8, name: 'Payment' },
];

/** Kept for backward-compat imports — prefer getStepsForBookingType */
export const WIZARD_STEPS: StepConfig[] = SCHEDULED_STEPS;

export function getStepsForBookingType(
  bookingType: BookingType | null,
  serviceType?: ServiceType | null,
): StepConfig[] {
  // Default to scheduled when no type chosen yet
  let steps: StepConfig[] =
    bookingType === 'emergency'
      ? [...EMERGENCY_STEPS]
      : [...SCHEDULED_STEPS];

  // Repair bookings skip tyre selection (nothing to pick)
  if (serviceType === 'repair') {
    steps = steps.filter(step => step.key !== 'tyre-selection');
  }

  // Re-number sequentially
  return steps.map((step, index) => ({
    ...step,
    number: index + 1,
  }));
}
