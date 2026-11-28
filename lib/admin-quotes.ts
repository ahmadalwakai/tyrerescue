import { z } from 'zod';
import { eq, inArray } from 'drizzle-orm';
import { readQuickBookSchedule, resolveQuickBookPricingContext, validateQuickBookSchedule, QuickBookScheduleError, type QuickBookSchedule } from '@/lib/quick-book-schedule';
import type { PricingContext } from '@/lib/pricing-engine';
import { authMobile } from '@/lib/auth';
import { db } from '@/lib/db';
import { quickBookings, type AdminQuoteDraft, type NewAdminQuoteDraft, type QuickBooking } from '@/lib/db/schema';
import {
  calculateQuickBookPricing,
  extractQuickBookTyreLineSelections,
  extractQuickBookTyreSnapshot,
  QuickBookPricingError,
  type QuickBookTyreLineInput,
  type QuickBookServiceType,
} from '@/lib/quick-book-pricing';
import { distanceResultToKm, resolveQuickBookDistance } from '@/lib/quick-book-distance';
import { resolveDistance } from '@/lib/mapbox';
import { normalizeUkPhoneNumber } from '@/lib/voodoo-sms';
import {
  ADMIN_QUOTE_PAYMENT_OPTIONS,
  ADMIN_QUOTE_STATUSES,
  type AdminQuote,
  type AdminQuoteNextAction,
  type AdminQuotePaymentHandoff,
  type AdminQuotePaymentOption,
  type AdminQuotePaymentSummary,
  type AdminQuoteStatus,
  type CreateAdminQuoteInput,
  type UpdateAdminQuoteInput,
} from '@/types/admin-quotes';

const DEFAULT_QUOTE_VALIDITY_MS = 2 * 60 * 60 * 1000;
const MAX_PRICE_AMOUNT_PENCE = 1_000_000;
const MAX_LOCKING_NUT_CHARGE_PENCE = 100_000;
const ADMIN_QUOTE_DEPOSIT_PERCENT = 20;

const EXPIRABLE_STATUSES: readonly AdminQuoteStatus[] = [
  'DRAFT',
  'QUOTED',
  'PAYMENT_PENDING',
];

const phoneSchema = z
  .string()
  .trim()
  .min(5, 'Enter a valid phone number')
  .max(30, 'Phone number is too long')
  .regex(/^[+\d\s().-]+$/, 'Enter a valid phone number')
  .nullable()
  .optional();

const nullableText = (max: number) => z.string().trim().max(max).nullable().optional();
const adminQuoteTyreLineSchema = z.object({
  id: nullableText(50),
  size: z.string().trim().min(1).max(30),
  quantity: z.number().int().min(1).max(10),
  axle: nullableText(20),
  loadIndex: nullableText(8),
  speedIndex: nullableText(8),
  runFlat: z.boolean().nullable().optional(),
  xl: z.boolean().nullable().optional(),
  commercial: z.boolean().nullable().optional(),
  brand: nullableText(80),
  pattern: nullableText(80),
  season: nullableText(40),
  source: nullableText(40),
  price: z.number().min(0).max(MAX_PRICE_AMOUNT_PENCE / 100).nullable().optional(),
});

export const adminQuoteStatusSchema = z.enum(ADMIN_QUOTE_STATUSES);
export const adminQuotePaymentOptionSchema = z.enum(ADMIN_QUOTE_PAYMENT_OPTIONS);

export const createAdminQuoteSchema = z.object({
  quickBookingId: z.string().uuid().nullable().optional(),
  bookingType: z.enum(['emergency', 'scheduled']).optional(),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
  customerName: nullableText(255),
  customerPhone: phoneSchema,
  address: nullableText(1_000),
  postcode: nullableText(20),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  tyreSize: nullableText(20),
  quantity: z.number().int().min(1).max(10).optional(),
  tyreLines: z.array(adminQuoteTyreLineSchema).max(6).optional(),
  items: z.array(adminQuoteTyreLineSchema).max(6).optional(),
  lockingWheelNutStatus: nullableText(50),
  lockingWheelNutChargePence: z.number().int().min(0).max(MAX_LOCKING_NUT_CHARGE_PENCE).nullable().optional(),
  priceAmount: z.number().int().min(0).max(MAX_PRICE_AMOUNT_PENCE).optional(),
  currency: z.literal('GBP').optional(),
  quoteStatus: adminQuoteStatusSchema.optional(),
  expiresAt: z.string().datetime().optional(),
  internalNotes: nullableText(2_000),
});

export const updateAdminQuoteSchema = z.object({
  quickBookingId: z.string().uuid().nullable().optional(),
  bookingType: z.enum(['emergency', 'scheduled']).optional(),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
  customerName: nullableText(255),
  customerPhone: phoneSchema,
  address: nullableText(1_000),
  postcode: nullableText(20),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  tyreSize: nullableText(20),
  quantity: z.number().int().min(1).max(10).optional(),
  tyreLines: z.array(adminQuoteTyreLineSchema).max(6).optional(),
  items: z.array(adminQuoteTyreLineSchema).max(6).optional(),
  lockingWheelNutStatus: nullableText(50),
  lockingWheelNutChargePence: z.number().int().min(0).max(MAX_LOCKING_NUT_CHARGE_PENCE).nullable().optional(),
  priceAmount: z.number().int().min(0).max(MAX_PRICE_AMOUNT_PENCE).optional(),
  quoteStatus: adminQuoteStatusSchema.optional(),
  expiresAt: z.string().datetime().optional(),
  internalNotes: nullableText(2_000),
  refreshPrice: z.boolean().optional(),
});

export const confirmAdminQuoteSchema = z.object({
  selectedPaymentOption: adminQuotePaymentOptionSchema,
  bookingType: z.enum(['emergency', 'scheduled']).optional(),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
  operatorNote: nullableText(2_000),
  idempotencyKey: z.string().trim().max(128).nullable().optional(),
});

export class AdminQuoteError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'AdminQuoteError';
    this.status = status;
  }
}

export type AdminQuoteAuth = {
  user: {
    id: string;
    email: string;
    name: string;
    role: 'admin';
  };
};

export type AdminQuoteAuthResult =
  | { ok: true; session: AdminQuoteAuth }
  | { ok: false; status: 401 | 403; error: string };

export async function authenticateAdminQuoteRequest(request: Request): Promise<AdminQuoteAuthResult> {
  const session = await authMobile(request);
  if (!session) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  if (session.user.role !== 'admin') {
    return { ok: false, status: 403, error: 'Forbidden' };
  }

  return {
    ok: true,
    session: {
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        role: 'admin',
      },
    },
  };
}

export function getDefaultQuoteExpiresAt(): Date {
  return new Date(Date.now() + DEFAULT_QUOTE_VALIDITY_MS);
}

export function getEffectiveAdminQuoteStatus(row: Pick<AdminQuoteDraft, 'quoteStatus' | 'expiresAt'>): AdminQuoteStatus {
  if (
    row.quoteStatus !== 'EXPIRED' &&
    EXPIRABLE_STATUSES.includes(row.quoteStatus) &&
    row.expiresAt.getTime() <= Date.now()
  ) {
    return 'EXPIRED';
  }
  return row.quoteStatus;
}

export function formatAdminQuotePrice(priceAmount: number, currency: 'GBP' = 'GBP'): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(priceAmount / 100);
}

export function calculateAdminQuoteDeposit(priceAmountPence: number): {
  depositAmountPence: number;
  remainingBalancePence: number;
} {
  const depositAmountPence = Math.round((priceAmountPence * ADMIN_QUOTE_DEPOSIT_PERCENT) / 100);
  return {
    depositAmountPence,
    remainingBalancePence: priceAmountPence - depositAmountPence,
  };
}

function isDepositPaymentOption(paymentOption: AdminQuotePaymentOption | null): boolean {
  return paymentOption === 'DEPOSIT_20' || paymentOption === 'DEPOSIT_15';
}

export function getAdminQuoteNextAction(paymentOption: AdminQuotePaymentOption): Exclude<AdminQuoteNextAction, 'ALREADY_CONFIRMED' | 'RECALCULATE_REQUIRED'> {
  if (paymentOption === 'FULL_PAYMENT') return 'TAKE_FULL_PAYMENT';
  if (isDepositPaymentOption(paymentOption)) return 'TAKE_DEPOSIT';
  if (paymentOption === 'CASH_ON_ARRIVAL') return 'MARK_CASH_PENDING';
  return 'SEND_PAYMENT_LINK';
}

export function getAdminQuoteStatusForPaymentOption(paymentOption: AdminQuotePaymentOption): AdminQuoteStatus {
  return paymentOption === 'CASH_ON_ARRIVAL' ? 'CONFIRMED_BY_PHONE' : 'PAYMENT_PENDING';
}

export function buildAdminQuotePaymentSummary(
  priceAmountPence: number,
  paymentOption: AdminQuotePaymentOption | null,
): AdminQuotePaymentSummary {
  const deposit = isDepositPaymentOption(paymentOption) ? calculateAdminQuoteDeposit(priceAmountPence) : null;
  return {
    totalAmountPence: priceAmountPence,
    formattedTotal: formatAdminQuotePrice(priceAmountPence),
    depositAmountPence: deposit?.depositAmountPence ?? null,
    formattedDeposit: deposit ? formatAdminQuotePrice(deposit.depositAmountPence) : null,
    remainingBalancePence: deposit?.remainingBalancePence ?? null,
    formattedRemaining: deposit ? formatAdminQuotePrice(deposit.remainingBalancePence) : null,
  };
}

export function buildAdminQuotePaymentHandoff(input: {
  paymentOption: AdminQuotePaymentOption | null;
  quickBookingId: string | null;
}): AdminQuotePaymentHandoff {
  if (!input.paymentOption) {
    return {
      canStartPayment: false,
      paymentUrl: null,
      clientSecret: null,
      message: 'Choose a payment option before starting payment.',
    };
  }

  if (input.paymentOption === 'PAYMENT_LINK') {
    return {
      canStartPayment: false,
      paymentUrl: null,
      clientSecret: null,
      message: 'Saved quote payment links are not connected yet. Keep the quote confirmed and copy the payment instruction for now.',
    };
  }

  if (input.quickBookingId) {
    return {
      canStartPayment: false,
      paymentUrl: null,
      clientSecret: null,
      message: 'Use the existing quick booking payment flow to create the booking before taking payment.',
    };
  }

  return {
    canStartPayment: false,
    paymentUrl: null,
    clientSecret: null,
    message: 'No safe booking conversion route is connected to this saved quote yet.',
  };
}

function formatQuoteExpiry(expiresAt: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Europe/London',
  }).format(expiresAt);
}

export function buildAdminQuoteWhatsAppMessage(input: {
  quoteRef: string;
  priceAmount: number;
  quantity: number;
  tyreSize: string | null;
  tyreLines?: Array<{
    sizeDisplay?: string | null;
    normalizedSize?: string | null;
    requestedSize?: string | null;
    quantity?: number | null;
    axle?: string | null;
    loadIndex?: string | null;
    speedIndex?: string | null;
    runFlat?: boolean | null;
    xl?: boolean | null;
    commercial?: boolean | null;
  }> | null;
  expiresAt: Date;
  bookingType?: QuickBookSchedule['bookingType'];
  scheduledAt?: string | null;
}): string {
  const tyreLines = (input.tyreLines ?? []).flatMap((line) => {
    const size = line.sizeDisplay?.trim() || line.normalizedSize?.trim() || line.requestedSize?.trim();
    if (!size) return [];
    const quantity = Math.max(1, Math.round(Number(line.quantity) || 1));
    const parts: string[] = [];
    if (line.axle) parts.push(`${line.axle}:`);
    parts.push(size);
    const loadSpeed = `${line.loadIndex ?? ''}${line.speedIndex ?? ''}`.trim();
    if (loadSpeed) parts.push(loadSpeed);
    if (line.runFlat === true) parts.push('run-flat');
    if (line.xl === true) parts.push('XL');
    if (line.commercial === true && !/C$/i.test(size)) parts.push('commercial');
    parts.push(`x${quantity}`);
    return [parts.join(' ')];
  });
  const tyreText = tyreLines.length > 0
    ? `for:\n${tyreLines.map((line) => `- ${line}`).join('\n')}`
    : `for ${input.quantity} tyre(s), size ${input.tyreSize?.trim() || 'the requested size'}.`;
  return [
    `Your quote is ${formatAdminQuotePrice(input.priceAmount)} ${tyreText}`,
    `Quote ref: ${input.quoteRef}.`,
    ...adminQuoteScheduleMessage(input),
    `This quote is valid until ${formatQuoteExpiry(input.expiresAt)}.`,
    'Call or WhatsApp us to confirm.',
  ].join('\n');
}

export function buildAdminQuoteConfirmationWhatsAppMessages(input: {
  quoteRef: string;
  priceAmount: number;
  bookingType?: QuickBookSchedule['bookingType'];
  scheduledAt?: string | null;
}): Record<AdminQuotePaymentOption, string> {
  const formattedPrice = formatAdminQuotePrice(input.priceAmount);
  const deposit = calculateAdminQuoteDeposit(input.priceAmount);
  const formattedDeposit = formatAdminQuotePrice(deposit.depositAmountPence);
  const formattedRemaining = formatAdminQuotePrice(deposit.remainingBalancePence);
  const scheduleText = adminQuoteScheduleMessage(input).join(' ');
  const suffix = scheduleText ? ` ${scheduleText}` : '';

  return {
    FULL_PAYMENT: `Your quote ${input.quoteRef} is confirmed. The total is ${formattedPrice}. Please complete payment to secure the job.${suffix}`,
    DEPOSIT_20: `Your quote ${input.quoteRef} is confirmed. Deposit: ${formattedDeposit}. Remaining balance: ${formattedRemaining}. Please complete the deposit to secure the job.${suffix}`,
    DEPOSIT_15: `Your quote ${input.quoteRef} is confirmed. Deposit: ${formattedDeposit}. Remaining balance: ${formattedRemaining}. Please complete the deposit to secure the job.${suffix}`,
    CASH_ON_ARRIVAL: `Your quote ${input.quoteRef} is confirmed for ${formattedPrice}. Payment is marked as cash on arrival.${suffix}`,
    PAYMENT_LINK: `Your quote ${input.quoteRef} is confirmed for ${formattedPrice}. Please use the payment link provided to secure the job.${suffix}`,
  };
}

function isAdminQuotePaymentOption(value: string | null): value is AdminQuotePaymentOption {
  return ADMIN_QUOTE_PAYMENT_OPTIONS.includes(value as AdminQuotePaymentOption);
}

function getSmsAvailability(customerPhone: string | null): { available: boolean; reason: string | null } {
  if (process.env.VOODOO_SMS_ENABLED === 'false') {
    return { available: false, reason: 'SMS sending is disabled for this environment.' };
  }
  if (!process.env.VOODOO_SMS_API_KEY) {
    return { available: false, reason: 'SMS service is not configured for this environment.' };
  }
  if (!customerPhone || !normalizeUkPhoneNumber(customerPhone)) {
    return { available: false, reason: 'A valid UK mobile number is required before sending SMS.' };
  }
  return { available: true, reason: null };
}

export function serializeAdminQuote(row: AdminQuoteDraft, timing: QuickBookSchedule & { scheduleNeedsReview?: boolean } = { bookingType: 'emergency', scheduledAt: null }): AdminQuote {
  const scheduleNeedsReview = Boolean(timing.scheduleNeedsReview || (timing.bookingType === 'scheduled' && !timing.scheduledAt));
  const effectiveStatus = getEffectiveAdminQuoteStatus(row);
  const quoteStatus = scheduleNeedsReview && effectiveStatus !== 'CANCELLED' && effectiveStatus !== 'PAID' ? 'EXPIRED' : effectiveStatus;
  const latitude = row.latitude == null ? null : Number(row.latitude);
  const longitude = row.longitude == null ? null : Number(row.longitude);
  const currency = row.currency === 'GBP' ? 'GBP' : 'GBP';
  const sms = getSmsAvailability(row.customerPhone);
  const selectedPaymentOption = isAdminQuotePaymentOption(row.selectedPaymentOption) ? row.selectedPaymentOption : null;
  const inactiveMessage = quoteStatus === 'EXPIRED'
    ? `Quote ${row.quoteRef} has expired. Please request a refreshed quote before confirming your booking.`
    : quoteStatus === 'CANCELLED' ? `Quote ${row.quoteRef} has been cancelled. Please contact us for a new quote.` : null;

  return {
    id: row.id,
    quoteRef: row.quoteRef,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    address: row.address,
    postcode: row.postcode,
    latitude: Number.isFinite(latitude) ? latitude : null,
    longitude: Number.isFinite(longitude) ? longitude : null,
    tyreSize: row.tyreSize,
    quantity: row.quantity,
    lockingWheelNutStatus: row.lockingWheelNutStatus,
    lockingWheelNutChargePence: row.lockingWheelNutChargePence,
    priceAmount: row.priceAmount,
    currency,
    quoteStatus,
    isExpired: quoteStatus === 'EXPIRED',
    expiresAt: row.expiresAt.toISOString(),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    confirmationMethod: row.confirmationMethod === 'PHONE' ? 'PHONE' : null,
    selectedPaymentOption,
    quickBookingId: row.quickBookingId,
    bookingType: timing.bookingType,
    scheduledAt: timing.scheduledAt,
    scheduleNeedsReview,
    createdByAdminId: row.createdByAdminId,
    internalNotes: row.internalNotes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    whatsappMessage: inactiveMessage ?? buildAdminQuoteWhatsAppMessage({
      quoteRef: row.quoteRef,
      priceAmount: row.priceAmount,
      quantity: row.quantity,
      tyreSize: row.tyreSize,
      expiresAt: row.expiresAt,
      bookingType: timing.bookingType,
      scheduledAt: timing.scheduledAt,
    }),
    confirmationWhatsAppMessages: inactiveMessage
      ? Object.fromEntries(ADMIN_QUOTE_PAYMENT_OPTIONS.map((option) => [option, inactiveMessage])) as Record<AdminQuotePaymentOption, string>
      : buildAdminQuoteConfirmationWhatsAppMessages({
      quoteRef: row.quoteRef,
      priceAmount: row.priceAmount,
      bookingType: timing.bookingType,
      scheduledAt: timing.scheduledAt,
    }),
    smsAvailable: sms.available,
    smsUnavailableReason: sms.reason,
  };
}

function adminQuoteScheduleMessage(input: { bookingType?: QuickBookSchedule['bookingType']; scheduledAt?: string | null }): string[] {
  if (input.bookingType !== 'scheduled') return [];
  if (!input.scheduledAt || !Number.isFinite(Date.parse(input.scheduledAt))) return ['Scheduled appointment needs a date and time before booking.'];
  return [`Scheduled service: ${formatQuoteExpiry(new Date(input.scheduledAt))} (UK time).`];
}

/** Share the quick-book lock with appointment edits and finalization. */
export async function withAdminQuoteScheduleLock<T>(quickBookingId: string | null | undefined, work: () => Promise<T>): Promise<T> {
  if (!quickBookingId) return work();
  const { withStripePaymentLock } = await import('@/lib/payments/stripe-payment-lock');
  return withStripePaymentLock(`quick-book:${quickBookingId}`, work);
}

/** Fetch linked timing in a batch so list and detail responses describe the actual booking draft. */
export async function serializeAdminQuotes(rows: AdminQuoteDraft[]): Promise<AdminQuote[]> {
  const ids = [...new Set(rows.flatMap((row) => row.quickBookingId ? [row.quickBookingId] : []))];
  const linked = ids.length ? await db.select({ id: quickBookings.id, priceBreakdown: quickBookings.priceBreakdown, updatedAt: quickBookings.updatedAt, bookingId: quickBookings.bookingId })
    .from(quickBookings).where(inArray(quickBookings.id, ids)) : [];
  const byId = new Map(linked.map((row) => [row.id, row]));
  return rows.map((row) => {
    const booking = row.quickBookingId ? byId.get(row.quickBookingId) : null;
    const timing = readQuickBookSchedule(booking?.priceBreakdown);
    const scheduleNeedsReview = timing.bookingType === 'scheduled' && !booking?.bookingId
      && Boolean(booking?.updatedAt && booking.updatedAt.getTime() > row.updatedAt.getTime());
    return serializeAdminQuote(row, { ...timing, scheduleNeedsReview });
  });
}

export async function serializeAdminQuoteWithSchedule(row: AdminQuoteDraft): Promise<AdminQuote> {
  return (await serializeAdminQuotes([row]))[0];
}

function assertReviewedQuoteTiming(input: Partial<QuickBookSchedule>, timing: QuickBookSchedule): void {
  if (timing.bookingType === 'scheduled' && (input.bookingType !== 'scheduled' || input.scheduledAt == null)) {
    throw new AdminQuoteError('Reload and review the scheduled appointment before using this quote.', 409);
  }
  const requestedAt = input.scheduledAt == null ? null : new Date(input.scheduledAt);
  if ((requestedAt && !Number.isFinite(requestedAt.getTime()))
    || (input.bookingType !== undefined && input.bookingType !== timing.bookingType)
    || (input.scheduledAt !== undefined && (requestedAt?.toISOString() ?? null) !== timing.scheduledAt)) {
    throw new AdminQuoteError('The appointment changed. Reprice the current draft before using its quote.', 409);
  }
}

async function assertQuoteTiming(input: QuotePricingInput, booking: QuickBooking | null): Promise<QuickBookSchedule> {
  const timing = readQuickBookSchedule(booking?.priceBreakdown);
  if (input.bookingType === 'scheduled' && !booking) throw new AdminQuoteError('Price the scheduled booking before saving its quote.', 409);
  assertReviewedQuoteTiming(input, timing);
  if (booking?.bookingId) throw new AdminQuoteError('This booking is already created. Start a new draft for another quote.', 409);
  try { await validateQuickBookSchedule(timing); }
  catch (error) { if (error instanceof QuickBookScheduleError) throw new AdminQuoteError(error.message, error.status); throw error; }
  return timing;
}

/** Only final booking creation reserves capacity; a phone confirmation must still check current availability. */
export async function validateAdminQuoteScheduleForConfirmation(row: AdminQuoteDraft, reviewedTiming?: Partial<QuickBookSchedule>): Promise<void> {
  const booking = await findQuickBooking(row.quickBookingId);
  const timing = readQuickBookSchedule(booking?.priceBreakdown);
  if (reviewedTiming) assertReviewedQuoteTiming(reviewedTiming, timing);
  if (timing.bookingType !== 'scheduled') return;
  if (!booking?.bookingId && booking?.updatedAt && booking.updatedAt.getTime() > row.updatedAt.getTime()) {
    throw new AdminQuoteError('The booking changed after this quote was saved. Recalculate and review the quote before confirming.', 409);
  }
  if (booking?.bookingId) return;
  try { await validateQuickBookSchedule(timing); }
  catch (error) { if (error instanceof QuickBookScheduleError) throw new AdminQuoteError(error.message, error.status); throw error; }
}

function optionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function optionalNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizePriceAmountPence(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(MAX_PRICE_AMOUNT_PENCE, Math.round(value)));
}

function normalizeQuoteTyreLines(input: {
  tyreLines?: QuickBookTyreLineInput[] | null;
  items?: QuickBookTyreLineInput[] | null;
}): QuickBookTyreLineInput[] {
  const rawLines = Array.isArray(input.tyreLines) && input.tyreLines.length > 0
    ? input.tyreLines
    : Array.isArray(input.items)
    ? input.items
    : [];

  return rawLines.flatMap((line, index) => {
    const size = optionalString(line.size);
    if (!size) return [];
    return [{
      id: optionalString(line.id) ?? `tyre-${index + 1}`,
      size,
      quantity: Math.max(1, Math.min(10, Math.round(Number(line.quantity) || 1))),
      axle: optionalString(line.axle),
      loadIndex: optionalString(line.loadIndex),
      speedIndex: optionalString(line.speedIndex),
      runFlat: typeof line.runFlat === 'boolean' ? line.runFlat : null,
      xl: typeof line.xl === 'boolean' ? line.xl : null,
      commercial: typeof line.commercial === 'boolean' ? line.commercial : null,
      brand: optionalString(line.brand),
      pattern: optionalString(line.pattern),
      season: optionalString(line.season),
      source: optionalString(line.source),
      price: typeof line.price === 'number' && Number.isFinite(line.price) ? line.price : null,
    }];
  });
}

function quickBookingTyreLines(quickBooking: QuickBooking | null): QuickBookTyreLineInput[] {
  if (!quickBooking) return [];
  const stored = extractQuickBookTyreLineSelections({ priceBreakdown: quickBooking.priceBreakdown });
  if (stored.length > 0) {
    return stored.map((line, index) => ({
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

  if (!quickBooking.tyreSize) return [];
  return [{
    id: 'tyre-1',
    size: quickBooking.tyreSize,
    quantity: quickBooking.tyreCount ?? 1,
  }];
}

function totalTyreLineQuantity(lines: QuickBookTyreLineInput[]): number {
  return lines.reduce((sum, line) => sum + Math.max(1, Math.min(10, Math.round(Number(line.quantity) || 1))), 0);
}

async function findQuickBooking(quickBookingId: string | null | undefined): Promise<QuickBooking | null> {
  if (!quickBookingId) return null;
  const [row] = await db
    .select()
    .from(quickBookings)
    .where(eq(quickBookings.id, quickBookingId))
    .limit(1);
  if (!row) {
    throw new AdminQuoteError('Quick booking not found', 400);
  }
  return row;
}

type QuotePricingInput = CreateAdminQuoteInput | UpdateAdminQuoteInput;

async function calculateQuotePrice(input: QuotePricingInput, quickBooking: QuickBooking | null): Promise<{
  priceAmount: number;
  tyreSize: string | null;
  quantity: number;
  latitude: number | null;
  longitude: number | null;
  address: string | null;
  postcode: string | null;
}> {
  const explicitTyreLines = normalizeQuoteTyreLines(input);
  const storedTyreLines = quickBookingTyreLines(quickBooking);
  const tyreLines = explicitTyreLines.length > 0 ? explicitTyreLines : storedTyreLines;
  const lineQuantity = totalTyreLineQuantity(tyreLines);
  const quantity = lineQuantity || (input.quantity ?? quickBooking?.tyreCount ?? 1);
  const tyreSize = optionalString(input.tyreSize) ?? optionalString(tyreLines[0]?.size) ?? quickBooking?.tyreSize ?? null;
  const latitude = input.latitude ?? optionalNumber(quickBooking?.locationLat);
  const longitude = input.longitude ?? optionalNumber(quickBooking?.locationLng);
  const address = optionalString(input.address) ?? quickBooking?.locationAddress ?? null;
  const postcode = optionalString(input.postcode) ?? quickBooking?.locationPostcode ?? null;
  const explicitFinalPayablePence = normalizePriceAmountPence(input.priceAmount);
  const forceRecalculation = 'refreshPrice' in input && input.refreshPrice === true;
  // Linked quote refreshes follow the draft already repriced by the booking API,
  // including any agreed final-price adjustment. A copied quote charge must not replace it.
  const hasExplicitLockingNutCharge = Object.prototype.hasOwnProperty.call(input, 'lockingWheelNutChargePence')
    && !(forceRecalculation && quickBooking);
  const lockingWheelNutChargePence = hasExplicitLockingNutCharge ? input.lockingWheelNutChargePence ?? 0 : 0;
  const quickBookingAdminAdjustmentAmount = optionalNumber(quickBooking?.adminAdjustmentAmount);
  const recalculationAdminAdjustmentAmount =
    hasExplicitLockingNutCharge
      ? lockingWheelNutChargePence / 100
      : quickBookingAdminAdjustmentAmount ?? 0;
  const recalculationAdminAdjustmentReason =
    hasExplicitLockingNutCharge
      ? lockingWheelNutChargePence > 0
        ? 'Locking wheel nut removal'
        : null
      : quickBooking?.adminAdjustmentReason ?? null;

  if (explicitFinalPayablePence != null && !forceRecalculation) {
    return {
      priceAmount: explicitFinalPayablePence,
      tyreSize,
      quantity,
      latitude,
      longitude,
      address,
      postcode,
    };
  }

  const canCalculate = Boolean(quickBooking || ((tyreLines.length > 0 || tyreSize) && latitude != null && longitude != null));

  if (!canCalculate) {
    if (explicitFinalPayablePence == null) {
      throw new AdminQuoteError('Unable to calculate quote price from the supplied data', 400);
    }
    return {
      priceAmount: explicitFinalPayablePence,
      tyreSize,
      quantity,
      latitude,
      longitude,
      address,
      postcode,
    };
  }

  const serviceType = (quickBooking?.serviceType ?? 'fit') as QuickBookServiceType;
  const quickBreakdown = quickBooking?.priceBreakdown as Record<string, unknown> | null | undefined;
  const schedule = readQuickBookSchedule(quickBreakdown);
  let distanceKm = optionalNumber(quickBooking?.distanceKm);
  let pricingDistanceMiles =
    typeof quickBreakdown?.pricingDistanceMiles === 'number' && Number.isFinite(quickBreakdown.pricingDistanceMiles)
      ? quickBreakdown.pricingDistanceMiles
      : distanceKm != null
      ? distanceKm * 0.621371
      : null;
  if (distanceKm == null && latitude != null && longitude != null) {
    const location = { lat: latitude, lng: longitude };
    const distanceResult = schedule.bookingType === 'scheduled'
      ? await resolveDistance(location, [])
      : await resolveQuickBookDistance(location);
    distanceKm = distanceResultToKm(distanceResult);
    pricingDistanceMiles = distanceResult.pricingDistanceMiles;
  }

  const selectedTyreLineSnapshots = quickBooking && explicitTyreLines.length === 0
    ? extractQuickBookTyreLineSelections({ priceBreakdown: quickBooking.priceBreakdown })
    : [];
  const selectedTyreSnapshot = quickBooking && selectedTyreLineSnapshots.length === 0
    ? extractQuickBookTyreSnapshot({
        selectedTyreProductId: quickBooking.selectedTyreProductId,
        selectedTyreUnitPrice: quickBooking.selectedTyreUnitPrice,
        selectedTyreBrand: quickBooking.selectedTyreBrand,
        selectedTyrePattern: quickBooking.selectedTyrePattern,
        selectedTyreSizeDisplay: quickBooking.tyreSize,
      })
    : null;
  const adminDistanceLimitMiles =
    typeof quickBreakdown?.adminDistanceLimitMiles === 'number' && Number.isFinite(quickBreakdown.adminDistanceLimitMiles)
      ? quickBreakdown.adminDistanceLimitMiles
      : undefined;

  try {
    const priced = await calculateQuickBookPricing({
      serviceType,
      tyreSize,
      tyreCount: quantity,
      tyreLines,
      distanceMiles: pricingDistanceMiles ?? (distanceKm ?? 5) * 0.621371,
      selectedTyreSnapshot,
      selectedTyreSnapshots: selectedTyreLineSnapshots,
      resolveTyreFromSize: selectedTyreLineSnapshots.length === 0 && !selectedTyreSnapshot,
      requireTyreForFit: serviceType === 'fit' && Boolean(tyreSize),
      adminAdjustmentAmount: recalculationAdminAdjustmentAmount,
      adminAdjustmentReason: recalculationAdminAdjustmentReason,
      adminDistanceLimitMiles,
      pricingContext: quickBooking && forceRecalculation
        ? resolveQuickBookPricingContext(schedule, typeof quickBreakdown?.pricingContext === 'string' ? quickBreakdown.pricingContext as PricingContext : undefined)
        : schedule.bookingType === 'scheduled' ? 'scheduled_mobile_fitting' : 'manual_quote',
      bookingDate: schedule.scheduledAt ? new Date(schedule.scheduledAt) : undefined,
    });

    return {
      priceAmount: Math.round(priced.breakdown.total * 100),
      tyreSize: priced.normalizedTyreSize ?? tyreSize,
      quantity,
      latitude,
      longitude,
      address,
      postcode,
    };
  } catch (error) {
    if (error instanceof QuickBookPricingError) {
      throw new AdminQuoteError(error.message, error.status);
    }
    throw error;
  }
}

export async function buildAdminQuoteInsert(input: CreateAdminQuoteInput, createdByAdminId: string): Promise<NewAdminQuoteDraft> {
  const quickBooking = await findQuickBooking(input.quickBookingId);
  await assertQuoteTiming(input, quickBooking);
  const priced = await calculateQuotePrice(input, quickBooking);
  const expiresAt = input.expiresAt ? new Date(input.expiresAt) : getDefaultQuoteExpiresAt();

  return {
    customerName: optionalString(input.customerName) ?? quickBooking?.customerName ?? null,
    customerPhone: optionalString(input.customerPhone) ?? quickBooking?.customerPhone ?? null,
    address: priced.address,
    postcode: priced.postcode,
    latitude: priced.latitude == null ? null : String(priced.latitude),
    longitude: priced.longitude == null ? null : String(priced.longitude),
    tyreSize: priced.tyreSize,
    quantity: priced.quantity,
    lockingWheelNutStatus: optionalString(input.lockingWheelNutStatus),
    lockingWheelNutChargePence: input.lockingWheelNutChargePence ?? 0,
    priceAmount: priced.priceAmount,
    currency: 'GBP',
    quoteStatus: input.quoteStatus ?? 'QUOTED',
    expiresAt,
    quickBookingId: quickBooking?.id ?? null,
    createdByAdminId,
    internalNotes: optionalString(input.internalNotes),
    updatedAt: new Date(),
  };
}

export async function buildAdminQuoteUpdate(input: UpdateAdminQuoteInput, existing: AdminQuoteDraft): Promise<Partial<NewAdminQuoteDraft>> {
  const requestedQuickBookingId = input.quickBookingId === undefined ? existing.quickBookingId : input.quickBookingId;
  if (existing.quickBookingId && requestedQuickBookingId !== existing.quickBookingId) throw new AdminQuoteError('Create a new quote to use a different booking draft.', 409);
  const quickBooking = await findQuickBooking(requestedQuickBookingId);
  if (input.quoteStatus !== 'CANCELLED') await assertQuoteTiming(input, quickBooking);
  const linkedScheduleChanged = Boolean(quickBooking && !quickBooking.bookingId
    && readQuickBookSchedule(quickBooking.priceBreakdown).bookingType === 'scheduled'
    && (!quickBooking.updatedAt || quickBooking.updatedAt.getTime() > existing.updatedAt.getTime()));
  const needsRepricing = Boolean(quickBooking && (getEffectiveAdminQuoteStatus(existing) === 'EXPIRED' || linkedScheduleChanged));
  const requestsActivation = (input.quoteStatus !== undefined && input.quoteStatus !== 'EXPIRED' && input.quoteStatus !== 'CANCELLED')
    || input.expiresAt !== undefined;
  if (needsRepricing && requestsActivation && input.refreshPrice !== true) {
    throw new AdminQuoteError('Recalculate this expired quote against the current booking draft before using it again.', 409);
  }
  const refreshFromLinkedDraft = needsRepricing && input.refreshPrice === true;
  const explicitFinalPayablePence = normalizePriceAmountPence(input.priceAmount);
  const hasExplicitFinalPayable = explicitFinalPayablePence != null && input.refreshPrice !== true;
  const shouldRefreshPrice = Boolean(
    !hasExplicitFinalPayable &&
      (input.refreshPrice ||
      input.quickBookingId !== undefined ||
      input.tyreSize !== undefined ||
      input.quantity !== undefined ||
      input.tyreLines !== undefined ||
      input.items !== undefined ||
      input.latitude !== undefined ||
      input.longitude !== undefined ||
      input.lockingWheelNutChargePence !== undefined),
  );

  const mergedForPricing: UpdateAdminQuoteInput = {
    quickBookingId: requestedQuickBookingId,
    customerName: input.customerName ?? existing.customerName,
    customerPhone: input.customerPhone ?? existing.customerPhone,
    address: input.address ?? (refreshFromLinkedDraft ? quickBooking?.locationAddress : existing.address),
    postcode: input.postcode ?? (refreshFromLinkedDraft ? quickBooking?.locationPostcode : existing.postcode),
    latitude: input.latitude ?? optionalNumber(refreshFromLinkedDraft ? quickBooking?.locationLat : existing.latitude),
    longitude: input.longitude ?? optionalNumber(refreshFromLinkedDraft ? quickBooking?.locationLng : existing.longitude),
    tyreSize: input.tyreSize ?? (refreshFromLinkedDraft ? quickBooking?.tyreSize : existing.tyreSize),
    quantity: input.quantity ?? (refreshFromLinkedDraft ? quickBooking?.tyreCount ?? 1 : existing.quantity),
    ...(input.tyreLines !== undefined ? { tyreLines: input.tyreLines } : {}),
    ...(input.items !== undefined ? { items: input.items } : {}),
    lockingWheelNutStatus: input.lockingWheelNutStatus ?? existing.lockingWheelNutStatus,
    ...(input.lockingWheelNutChargePence !== undefined
      ? { lockingWheelNutChargePence: input.lockingWheelNutChargePence }
      : !quickBooking ? { lockingWheelNutChargePence: existing.lockingWheelNutChargePence ?? 0 } : {}),
    ...(input.refreshPrice === true ? { refreshPrice: true } : {}),
    ...(explicitFinalPayablePence != null ? { priceAmount: explicitFinalPayablePence } : {}),
  };

  const update: Partial<NewAdminQuoteDraft> = { updatedAt: new Date() };

  if (input.customerName !== undefined) update.customerName = optionalString(input.customerName);
  if (input.customerPhone !== undefined) update.customerPhone = optionalString(input.customerPhone);
  if (input.address !== undefined) update.address = optionalString(input.address);
  if (input.postcode !== undefined) update.postcode = optionalString(input.postcode);
  if (input.latitude !== undefined) update.latitude = input.latitude == null ? null : String(input.latitude);
  if (input.longitude !== undefined) update.longitude = input.longitude == null ? null : String(input.longitude);
  if (input.tyreSize !== undefined) update.tyreSize = optionalString(input.tyreSize);
  if (input.quantity !== undefined) update.quantity = input.quantity;
  if (input.lockingWheelNutStatus !== undefined) update.lockingWheelNutStatus = optionalString(input.lockingWheelNutStatus);
  if (input.lockingWheelNutChargePence !== undefined) update.lockingWheelNutChargePence = input.lockingWheelNutChargePence ?? 0;
  if (input.quoteStatus !== undefined) update.quoteStatus = input.quoteStatus;
  if (input.expiresAt !== undefined) update.expiresAt = new Date(input.expiresAt);
  if (input.internalNotes !== undefined) update.internalNotes = optionalString(input.internalNotes);
  if (input.quickBookingId !== undefined) update.quickBookingId = quickBooking?.id ?? null;
  // Notes-only edits cannot make a stale quote current by advancing updatedAt.
  if (needsRepricing && input.refreshPrice !== true && input.quoteStatus !== 'CANCELLED') update.quoteStatus = 'EXPIRED';

  if (shouldRefreshPrice) {
    const priced = await calculateQuotePrice(mergedForPricing, quickBooking);
    update.priceAmount = priced.priceAmount;
    update.tyreSize = priced.tyreSize;
    update.quantity = priced.quantity;
    update.latitude = priced.latitude == null ? null : String(priced.latitude);
    update.longitude = priced.longitude == null ? null : String(priced.longitude);
    update.address = priced.address;
    update.postcode = priced.postcode;
    if (input.refreshPrice) {
      update.expiresAt = getDefaultQuoteExpiresAt();
      if (getEffectiveAdminQuoteStatus(existing) === 'EXPIRED' || linkedScheduleChanged) {
        update.quoteStatus = 'QUOTED';
        update.confirmedAt = null;
        update.confirmationMethod = null;
        update.selectedPaymentOption = null;
      }
    }
  } else if (explicitFinalPayablePence != null) {
    update.priceAmount = explicitFinalPayablePence;
  }

  return update;
}
