import type {
  AssistedChatDraft,
  AssistedChatLocation,
  AssistedChatQuoteBreakdown,
  BookingTyreLine,
} from '../types/assisted-chat';
import {
  buildBookingTyreLinePayload,
  createBookingTyreLine,
  isAssistedChatServiceOnly,
  normalizeAssistedChatTyreSize,
  validateBookingTyreLines,
} from './assisted-chat-workflow';
import { buildBookingSchedulePatch, getBookingScheduleError, getLondonDateString } from './booking-schedule';
import { appendUniqueNote } from './call-booking-draft';
import { buildConfirmedLocationPatch } from './location-confirm';
import { normalizePhoneForWhatsApp } from './money';
import type { QuickEntryLocation } from './quick-entry-location';
import type { QuickEntryParse } from './quick-entry-parser';

/**
 * Quick entry draft rules. Pure functions: they only describe a LOCAL draft
 * patch. Nothing here saves a quote, sends a message, creates a payment link
 * or dispatches a job.
 */

export type QuickEntryTimingResolution =
  | { kind: 'none' }
  | { kind: 'asap' }
  | { kind: 'scheduled'; iso: string; label: string }
  /** `date` is set when the text named a day; a slot picked on another day does not satisfy it. */
  | { kind: 'needs_slot'; raw: string; message: string; date?: string };

export interface QuickEntryMissing {
  code:
    | 'tyre_size'
    | 'size_unsure'
    | 'address'
    | 'too_many_tyres'
    | 'too_many_sizes'
    | 'timing'
    | 'schedule'
    | 'locking_nut_charge';
  message: string;
}

export interface QuickEntryDraftPatchResult {
  patch: Partial<AssistedChatDraft>;
  next: AssistedChatDraft;
  missing: QuickEntryMissing[];
  pricingChanged: boolean;
}

const LOCKED_MESSAGE = 'This draft has a saved quote or booking. Start a new draft for a new quick entry.';
const TIMING_REVIEW_MESSAGE = 'Open Bookings to review this booking’s appointment before changing its price.';
const MAX_TYRES = 10;
const MAX_SIZES = 4;
const LOCKING_NUT_NOTE = 'Locking wheel nut mentioned – check the key is available.';
const PRICING_KEYS = ['location', 'tyreLines', 'tyreConfirmedFromSidewall', 'serviceType', 'bookingType', 'scheduledAt'] as const;

/**
 * Unlike getCallBookingDraftBlockedReason, quickBookingId alone does NOT
 * block: a re-press PATCHes the same quick_bookings pricing row, exactly like
 * the PRICE-stage Get Price after an edit, and no saved admin quote is
 * affected. Anything already saved, paid, linked or dispatched blocks.
 */
export function getQuickEntryBlockedReason(draft: AssistedChatDraft): string | null {
  if (
    draft.savedQuoteId ||
    draft.savedQuoteRef ||
    draft.paymentLink ||
    draft.dispatchedBookingId ||
    draft.dispatchedRefNumber ||
    draft.externalPayment ||
    draft.manualPaymentRecorded
  ) {
    return LOCKED_MESSAGE;
  }
  if (draft.bookingTimingNeedsReview) return TIMING_REVIEW_MESSAGE;
  return null;
}

/** A different caller's number typed on a draft that is already priced. */
export function getQuickEntryCallerConflict(draft: AssistedChatDraft, parse: QuickEntryParse): string | null {
  const current = draft.customer?.phone?.trim() ?? '';
  if (!draft.quickBookingId || !current || !parse.phone) return null;
  if (normalizePhoneForWhatsApp(current) === normalizePhoneForWhatsApp(parse.phone)) return null;
  const last4 = current.replace(/\D/g, '').slice(-4);
  return `This draft is already priced for another caller (…${last4}). Start a new draft for this caller.`;
}

function normalizedLineKey(lines: BookingTyreLine[]): string {
  return JSON.stringify(buildBookingTyreLinePayload(lines).map((line) => [line.size, line.quantity]));
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function displaySize(size: string): string {
  return size.replace('/R', 'R');
}

function sameConfirmedLocation(location: AssistedChatLocation, target: Extract<QuickEntryLocation, { kind: 'confirmed' }>): boolean {
  return (
    location.method === 'address' &&
    location.status === 'received' &&
    location.address === target.address &&
    location.lat === target.center[1] &&
    location.lng === target.center[0] &&
    (location.postcode ?? null) === (target.postcode ?? null)
  );
}

/**
 * The text's time could not be matched to a slot. Once the admin has picked a
 * valid slot under Booking time (on the requested day, when the text named
 * one), that slot is used and pricing is no longer blocked; the requested
 * time stays in the note.
 */
function timingMessageFor(timing: QuickEntryTimingResolution, next: AssistedChatDraft, now: Date): string | null {
  if (timing.kind !== 'needs_slot') return null;
  const scheduledAt = next.bookingType === 'scheduled' ? next.scheduledAt : null;
  if (scheduledAt && !getBookingScheduleError(next, now)) {
    const pickedDay = getLondonDateString(new Date(scheduledAt));
    if (!timing.date || timing.date === pickedDay) return null;
  }
  return timing.message;
}

/**
 * Builds ONE combined local patch from the parsed text. A field absent from
 * the text keeps its draft value. Running it again on `next` with the same
 * inputs yields an empty patch. Throws when the draft is locked.
 */
export function buildQuickEntryDraftPatch(
  draft: AssistedChatDraft,
  parse: QuickEntryParse,
  location: QuickEntryLocation,
  timing: QuickEntryTimingResolution,
  opts: { confirmSize: boolean; now: Date },
): QuickEntryDraftPatchResult {
  const blocked = getQuickEntryBlockedReason(draft);
  if (blocked) throw new Error(blocked);

  const patch: Partial<AssistedChatDraft> = {};
  const earlyMissing: QuickEntryMissing[] = [];

  // Customer: always a whole object; customerEmailMode is never changed.
  patch.customer = {
    ...draft.customer,
    ...(parse.name ? { name: parse.name } : {}),
    ...(parse.phone ? { phone: parse.phone } : {}),
    ...(parse.email ? { email: parse.email } : {}),
  };

  if (parse.serviceType) patch.serviceType = parse.serviceType;
  const serviceType = patch.serviceType ?? draft.serviceType;
  const serviceOnly = isAssistedChatServiceOnly(serviceType);

  const noteLines: string[] = [];
  if (parse.problem) noteLines.push(`Problem: ${parse.problem}`);
  if (parse.registration) noteLines.push(`Reg: ${parse.registration}`);
  if (parse.loadSpeed) noteLines.push(`Load/speed: ${parse.loadSpeed}`);
  if (parse.leftover.length) noteLines.push(`Extra: ${parse.leftover.join('; ')}`);
  if (parse.mentionsLockingNut && serviceType !== 'locking_nut') noteLines.push(LOCKING_NUT_NOTE);

  // Tyres.
  if (parse.tyres.length > 0 && !serviceOnly) {
    const total = parse.tyres.reduce((sum, tyre) => sum + tyre.quantity, 0);
    if (total > MAX_TYRES) {
      earlyMissing.push({ code: 'too_many_tyres', message: 'The pricing engine accepts at most 10 tyres per booking. Check the quantity.' });
    } else if (parse.tyres.length > MAX_SIZES) {
      earlyMissing.push({ code: 'too_many_sizes', message: 'More than 4 sizes. Add the extra tyres in the Tyre step.' });
    } else {
      const lines = parse.tyres.map((tyre, index) =>
        createBookingTyreLine({
          id: index === 0 ? (draft.tyreLines[0]?.id ?? 'tyre-1') : `tyre-${index + 1}`,
          size: tyre.size,
          quantity: tyre.quantity,
        }),
      );
      const linesUnchanged = normalizedLineKey(lines) === normalizedLineKey(draft.tyreLines);
      if (!linesUnchanged) patch.tyreLines = lines;
      // Product decision: a typed size counts as read from the sidewall,
      // unless the admin wrote an uncertainty word. The same lines the admin
      // already confirmed stay confirmed.
      patch.tyreConfirmedFromSidewall =
        !parse.tyres.some((tyre) => tyre.uncertain) ||
        opts.confirmSize ||
        (linesUnchanged && draft.tyreConfirmedFromSidewall);
    }
  } else if (parse.tyres.length === 0 && opts.confirmSize && !serviceOnly && !validateBookingTyreLines(draft.tyreLines)) {
    // An explicit tap on 'Size is correct', which shows the size.
    patch.tyreConfirmedFromSidewall = true;
  }
  if (parse.tyres.length > 0 && serviceOnly) {
    noteLines.push(`Reported tyre size: ${parse.tyres.map((tyre) => tyre.size).join(', ')} (confirm before tyre work).`);
  }

  // Timing.
  if (timing.kind === 'asap') {
    if (draft.bookingType === 'scheduled') Object.assign(patch, buildBookingSchedulePatch(draft, 'emergency', null));
  } else if (timing.kind === 'scheduled') {
    Object.assign(patch, buildBookingSchedulePatch(draft, 'scheduled', timing.iso));
  } else if (timing.kind === 'needs_slot') {
    noteLines.push(`Requested time: ${timing.raw} (pick a slot)`);
  }

  // Location. Coordinates only ever come from a geocoder feature.
  if (location.kind === 'confirmed') {
    if (!sameConfirmedLocation(draft.location, location)) {
      Object.assign(patch, buildConfirmedLocationPatch(draft, location.address, location.center, location.postcode));
    }
  } else if (location.kind === 'choose' || location.kind === 'none') {
    // Written UNCONFIRMED, so old coordinates can never price new text.
    patch.location = {
      ...draft.location,
      method: 'address',
      address: location.query,
      lat: null,
      lng: null,
      postcode: parse.postcode,
      link: null,
      whatsappLink: null,
      status: 'idle',
    };
  }

  // Note: identical lines are never duplicated.
  let note = draft.note ?? '';
  for (const line of noteLines) {
    if (!`\n${note.trim()}\n`.includes(`\n${line}\n`)) note = appendUniqueNote(note, line);
  }
  if (note !== (draft.note ?? '')) patch.note = note;

  const pricingChanged = PRICING_KEYS.some((key) => key in patch && !sameValue(patch[key], draft[key]));
  if (pricingChanged) {
    // Also clears an old manual price, so it never survives a re-price of new details.
    patch.quote = null;
    patch.priceNeedsRefresh = Boolean(patch.priceNeedsRefresh || draft.quote || draft.priceNeedsRefresh);
    patch.manualPriceGbp = null;
    patch.paymentChoice = null;
    patch.paymentLink = null;
  }

  // Drop every no-op key, so a re-run on `next` yields {}.
  for (const key of Object.keys(patch) as Array<keyof AssistedChatDraft>) {
    if (sameValue(patch[key], draft[key])) delete patch[key];
  }

  const next: AssistedChatDraft = { ...draft, ...patch };
  const missing: QuickEntryMissing[] = [...earlyMissing];
  const nextServiceOnly = isAssistedChatServiceOnly(next.serviceType);

  if (!nextServiceOnly && earlyMissing.length === 0) {
    const currentSizes = buildBookingTyreLinePayload(next.tyreLines).map((line) => normalizeAssistedChatTyreSize(line.size) ?? line.size);
    if (parse.tyres.length === 0 && parse.alternativeSizes.length > 0) {
      // Never price an older size while the text names alternatives.
      const listed = parse.alternativeSizes.map(displaySize).join(' or ');
      missing.push({
        code: 'tyre_size',
        message: `${parse.alternativeSizes.length === 2 ? 'Two' : 'Several'} possible sizes (${listed}). Keep the right one and press again.`,
      });
    } else if (parse.tyres.length === 0 && parse.unreadableSize) {
      // A size was typed but could not be read: never price the older size.
      missing.push({ code: 'tyre_size', message: `The tyre size could not be read (${parse.unreadableSize}). Fix it and press again.` });
    } else if (parse.tyres.length === 0 && parse.rejectedSizes.some((size) => currentSizes.includes(size))) {
      // The text rules out the size the draft would price.
      missing.push({ code: 'tyre_size', message: 'The mentioned size was ruled out. Add the correct size.' });
    } else if (validateBookingTyreLines(next.tyreLines)) {
      missing.push({ code: 'tyre_size', message: 'Add the tyre size (e.g. 205/55R16).' });
    } else if (!next.tyreConfirmedFromSidewall) {
      missing.push({ code: 'size_unsure', message: 'Confirm the tyre size on the sidewall, then tap “Size is correct”.' });
    }
  }

  // An incomplete postcode the location step could not use never prices old coordinates.
  const incompletePostcode = location.kind === 'missing' && Boolean(parse.outwardPostcode) && !parse.postcode;
  if (next.location.lat == null || next.location.lng == null || incompletePostcode) {
    missing.push({
      code: 'address',
      message:
        parse.outwardPostcode && !parse.postcode
          ? `The postcode looks incomplete (${parse.outwardPostcode}). Add the full postcode.`
          : 'Add the postcode or street address to get a price.',
    });
  }

  if (!nextServiceOnly && next.lockingNut?.answer === 'no') {
    const charge = next.lockingNut.chargeGbp;
    if (charge == null || !Number.isFinite(charge) || charge < 0) {
      missing.push({ code: 'locking_nut_charge', message: 'Enter the locking wheel nut removal charge in the Tyre step.' });
    }
  }

  const timingMessage = timingMessageFor(timing, next, opts.now);
  if (timingMessage) missing.push({ code: 'timing', message: timingMessage });

  const scheduleError = getBookingScheduleError(next, opts.now);
  if (scheduleError) missing.push({ code: 'schedule', message: scheduleError });

  return { patch, next, missing, pricingChanged };
}

/** Everything the engine price depends on. A change after pricing makes the result stale. */
export function pricingFingerprint(draft: AssistedChatDraft): string {
  return JSON.stringify([
    draft.location.lat,
    draft.location.lng,
    draft.serviceType,
    draft.tyreLines.map((line) => [normalizeAssistedChatTyreSize(line.size) ?? line.size.trim(), line.quantity]),
    draft.tyreConfirmedFromSidewall,
    draft.bookingType,
    draft.scheduledAt ?? null,
    draft.lockingNut.answer,
    draft.lockingNut.chargeGbp,
  ]);
}

/**
 * 'current' only while the draft still holds this exact quote object and
 * nothing the price depends on changed; otherwise 'stale'.
 */
export function getQuickEntryResultState(
  draft: AssistedChatDraft,
  result: { quote: AssistedChatQuoteBreakdown; fingerprint: string } | null,
): 'current' | 'stale' | null {
  if (!result) return null;
  return draft.quote === result.quote && !draft.priceNeedsRefresh && pricingFingerprint(draft) === result.fingerprint
    ? 'current'
    : 'stale';
}
