import type {
  AssistedChatBookingType,
  AssistedChatDraft,
  AssistedChatQuoteBreakdown,
  AssistedChatServiceType,
  PriceDraftOptions,
  PriceDraftResult,
} from '../types/assisted-chat';
import { buildBookingTyreLinePayload, compactAssistedChatTyreSize, isAssistedChatServiceOnly } from './assisted-chat-workflow';
import { formatBookingSchedule } from './booking-schedule';
import {
  buildQuickEntryDraftPatch,
  getQuickEntryBlockedReason,
  getQuickEntryCallerConflict,
  pricingFingerprint,
  type QuickEntryMissing,
  type QuickEntryTimingResolution,
} from './quick-entry-draft';
import {
  resolveQuickEntryLocation,
  type AddressSearchFn,
  type QuickEntryChosenLocation,
  type QuickEntryLastPick,
  type QuickEntryLocation,
} from './quick-entry-location';
import {
  hasQuickEntryContent,
  normalizeQuickEntryText,
  parseQuickEntry,
  type QuickEntryParse,
  type QuickEntryTiming,
} from './quick-entry-parser';

/**
 * The Quick entry pipeline: parse locally, geocode, check the slot, apply ONE
 * local draft patch, then price the merged draft with /api/admin/quick-book.
 *
 * The deps deliberately have NO save, confirm, send, location-link, dispatch or
 * payment functions. Nothing is saved, sent, confirmed, assigned or
 * dispatched, and no payment link is created; the admin continues manually.
 */

export type QuickEntryStep = 'reading' | 'locating' | 'checking_time' | 'pricing';

export interface QuickEntrySlot {
  date: string;
  timeStart: string;
  timeEnd: string;
  label: string;
}

export interface QuickEntryDeps {
  getDraft(): AssistedChatDraft;
  isCurrent(): boolean;
  getBusyReason(): string | null;
  search: AddressSearchFn;
  loadSlots(date: string): Promise<QuickEntrySlot[]>;
  applyPatch(patch: Partial<AssistedChatDraft>): void;
  priceDraft(draft: AssistedChatDraft, options: PriceDraftOptions): Promise<PriceDraftResult>;
  onStep(step: QuickEntryStep): void;
  now(): Date;
}

export interface QuickEntryRunOptions {
  chosen?: QuickEntryChosenLocation | null;
  /** The admin's earlier pick: kept (no new search) while the location text is unchanged. */
  lastPick?: QuickEntryLastPick | null;
  confirmSize?: boolean;
  previous?: { text: string; fingerprint: string; quote: AssistedChatQuoteBreakdown } | null;
}

export type QuickEntryOutcome =
  | {
      status: 'priced';
      parse: QuickEntryParse;
      location: QuickEntryLocation;
      quote: AssistedChatQuoteBreakdown;
      fingerprint: string;
      reused: boolean;
      tyreSummary: string[];
      serviceType: AssistedChatServiceType;
      bookingType: AssistedChatBookingType;
      scheduledAt: string | null;
      address: string;
      approximate: boolean;
    }
  | {
      status: 'needs_location';
      parse: QuickEntryParse;
      location: Extract<QuickEntryLocation, { kind: 'choose' | 'none' | 'error' }>;
      missing: QuickEntryMissing[];
    }
  | { status: 'needs_input'; parse: QuickEntryParse; location: QuickEntryLocation; missing: QuickEntryMissing[] }
  | { status: 'price_failed'; parse: QuickEntryParse; code: Exclude<PriceDraftResult, { ok: true }>['code']; error: string }
  | { status: 'blocked'; message: string; action: 'new_draft' | 'wait' }
  | { status: 'stale'; message: string }
  | { status: 'error'; message: string };

const NOTHING_RECOGNISED = 'Nothing recognised. Try: John Smith 07700 900123, 2x 205/55R16, G51 2AB, puncture, asap';
const SCOPE_CHANGED = 'The account or draft changed. Press Get price & ETA again.';
const DRAFT_CHANGED = 'The draft changed while looking up the address. Press Get price & ETA again.';
const OUT_OF_RANGE = 'That time is in the past or more than 14 days ahead. Pick a slot under Booking time.';

// Duck-typed rather than instanceof, so errors from any JS realm keep their text.
function errorMessage(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : fallback;
}

function slotDayLabel(date: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(
    new Date(`${date}T12:00:00Z`),
  );
}

/** Scheduled only when an available slot starts EXACTLY at the parsed time. Never throws. */
export async function resolveQuickEntryTiming(
  timing: QuickEntryTiming,
  deps: Pick<QuickEntryDeps, 'loadSlots'>,
): Promise<QuickEntryTimingResolution> {
  if (timing.kind === 'none') return { kind: 'none' };
  if (timing.kind === 'asap') return { kind: 'asap' };
  if (timing.kind === 'unclear') {
    const message =
      timing.reason === 'vague' || timing.reason === 'conflict'
        ? `Timing is unclear (“${timing.raw}”). Pick a slot under Booking time, then press Get price & ETA again.`
        : OUT_OF_RANGE;
    return { kind: 'needs_slot', raw: timing.raw, message };
  }
  let slots: QuickEntrySlot[];
  try {
    slots = await deps.loadSlots(timing.date);
  } catch (error) {
    const message = errorMessage(error, 'Could not load appointment times.');
    return { kind: 'needs_slot', raw: timing.raw, message: `Could not check appointment times: ${message}`, date: timing.date };
  }
  const slot = Array.isArray(slots) ? slots.find((entry) => entry.timeStart === timing.time) : undefined;
  if (!slot) {
    return {
      kind: 'needs_slot',
      raw: timing.raw,
      message: `No free slot starts at ${timing.time} on ${slotDayLabel(timing.date)}. Pick one under Booking time, then press again.`,
      date: timing.date,
    };
  }
  return { kind: 'scheduled', iso: timing.iso, label: formatBookingSchedule({ bookingType: 'scheduled', scheduledAt: timing.iso }) };
}

function lockOutcome(draft: AssistedChatDraft, parse: QuickEntryParse, deps: QuickEntryDeps): QuickEntryOutcome | null {
  const busy = deps.getBusyReason();
  if (busy) return { status: 'blocked', message: busy, action: 'wait' };
  const blocked = getQuickEntryBlockedReason(draft);
  if (blocked) return { status: 'blocked', message: blocked, action: 'new_draft' };
  const conflict = getQuickEntryCallerConflict(draft, parse);
  if (conflict) return { status: 'blocked', message: conflict, action: 'new_draft' };
  return null;
}

function tyreSummaryOf(draft: AssistedChatDraft): string[] {
  return isAssistedChatServiceOnly(draft.serviceType)
    ? []
    : buildBookingTyreLinePayload(draft.tyreLines).map((line) => `${line.quantity} × ${compactAssistedChatTyreSize(line.size)}`);
}

function pricedOutcome(
  parse: QuickEntryParse,
  location: QuickEntryLocation,
  draft: AssistedChatDraft,
  quote: AssistedChatQuoteBreakdown,
  reused: boolean,
): QuickEntryOutcome {
  const address = draft.location.address ?? '';
  return {
    status: 'priced',
    parse,
    location,
    quote,
    fingerprint: pricingFingerprint(draft),
    reused,
    tyreSummary: tyreSummaryOf(draft),
    serviceType: draft.serviceType,
    bookingType: draft.bookingType,
    scheduledAt: draft.scheduledAt ?? null,
    address,
    approximate: location.kind === 'confirmed' ? location.approximate : address.includes('(postcode centre'),
  };
}

/** Never throws: every failure becomes an outcome the card can show. */
export async function runQuickEntry(text: string, opts: QuickEntryRunOptions, deps: QuickEntryDeps): Promise<QuickEntryOutcome> {
  try {
    // 1. READ (local only).
    deps.onStep('reading');
    const now = deps.now();
    const parse = parseQuickEntry(text, now);
    if (!hasQuickEntryContent(parse)) return { status: 'error', message: NOTHING_RECOGNISED };

    // 2. LOCK CHECKS on the latest committed draft.
    if (!deps.isCurrent()) return { status: 'stale', message: SCOPE_CHANGED };
    const d0 = deps.getDraft();
    const locked0 = lockOutcome(d0, parse, deps);
    if (locked0) return locked0;

    // 3. RE-PRESS NO-OP: identical text on an unchanged, already priced draft.
    const previous = opts.previous ?? null;
    if (
      previous &&
      !opts.chosen &&
      !opts.confirmSize &&
      d0.quote &&
      normalizeQuickEntryText(text) === previous.text &&
      d0.quote === previous.quote &&
      !d0.priceNeedsRefresh &&
      pricingFingerprint(d0) === previous.fingerprint
    ) {
      return pricedOutcome(parse, { kind: 'keep' }, d0, d0.quote, true);
    }

    // 4. LOCATE (geocoder only; never auto-picks an ambiguous result).
    if (opts.chosen || parse.postcode || parse.streetText) deps.onStep('locating');
    const location = await resolveQuickEntryLocation(parse, {
      search: deps.search,
      draft: d0,
      chosen: opts.chosen ?? null,
      lastPick: opts.lastPick ?? null,
    });
    if (!deps.isCurrent()) return { status: 'stale', message: SCOPE_CHANGED };
    if (location.kind === 'error') {
      // A failed lookup changes nothing; Retry re-runs the same text.
      return { status: 'needs_location', parse, location, missing: [] };
    }

    // 5. TIME.
    if (parse.timing.kind === 'scheduled') deps.onStep('checking_time');
    const timing = await resolveQuickEntryTiming(parse.timing, deps);

    // 6. RE-VALIDATE after the awaits: nothing is written on a stale run.
    if (!deps.isCurrent()) return { status: 'stale', message: SCOPE_CHANGED };
    const d1 = deps.getDraft();
    if (d1.updatedAt !== d0.updatedAt) return { status: 'stale', message: DRAFT_CHANGED };
    const locked1 = lockOutcome(d1, parse, deps);
    if (locked1) return locked1;

    // 7. BUILD AND APPLY one combined local patch (partial success is normal).
    const { patch, next, missing } = buildQuickEntryDraftPatch(d1, parse, location, timing, {
      confirmSize: Boolean(opts.confirmSize),
      now,
    });
    deps.applyPatch(patch);

    // 8. MISSING INPUTS: no pricing.
    if (location.kind === 'choose' || location.kind === 'none') return { status: 'needs_location', parse, location, missing };
    if (missing.length > 0) return { status: 'needs_input', parse, location, missing };

    // 9. PRICE the locally merged draft (avoids the hook's stale closure).
    deps.onStep('pricing');
    let target = next;
    let result = await deps.priceDraft(target, { isCurrent: deps.isCurrent });
    if (!result.ok && result.code === 'expired') {
      if (!deps.isCurrent()) return { status: 'stale', message: SCOPE_CHANGED };
      // The hook already reset the ids; retry ONCE as a new pricing row.
      target = { ...next, quickBookingId: null, savedQuoteId: null, savedQuoteRef: null };
      result = await deps.priceDraft(target, { isCurrent: deps.isCurrent });
    }

    // 10. RESULT.
    if (result.ok) return pricedOutcome(parse, location, target, result.quote, false);
    if (result.code === 'stale') return { status: 'stale', message: result.error || SCOPE_CHANGED };
    return { status: 'price_failed', parse, code: result.code, error: result.error };
  } catch (error) {
    return { status: 'error', message: errorMessage(error, 'Quick entry failed.') };
  }
}
