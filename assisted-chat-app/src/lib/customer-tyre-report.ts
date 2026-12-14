/**
 * The tyre size a customer sends from the location link, after their location.
 * The server keeps it in the quick booking's priceBreakdown.customerTyreReport
 * and never changes the quote; this draft takes it from there.
 */
import type { AssistedChatDraft, BookingTyreLine } from '@/types/assisted-chat';
import {
  createBookingTyreLine,
  ensureBookingTyreLines,
  isAssistedChatServiceOnly,
  normalizeAssistedChatTyreSize,
} from './assisted-chat-workflow';

export interface CustomerTyreReport {
  answer: 'size' | 'confirm' | 'unknown';
  /** Canonical sizes, e.g. 205/55/R16. */
  sizes: string[];
  at: string;
}

/** The server keeps the size step open for 30 minutes after the link expires. */
export const CUSTOMER_TYRE_SIZE_GRACE_MS = 30 * 60 * 1000;

export function readCustomerTyreReport(priceBreakdown: unknown): CustomerTyreReport | null {
  if (!priceBreakdown || typeof priceBreakdown !== 'object') return null;
  const raw = (priceBreakdown as Record<string, unknown>).customerTyreReport;
  if (!raw || typeof raw !== 'object') return null;
  const { answer, sizes, at } = raw as Record<string, unknown>;
  if (answer !== 'size' && answer !== 'confirm' && answer !== 'unknown') return null;
  if (typeof at !== 'string' || !at) return null;
  if (!Array.isArray(sizes) || !sizes.every((size) => typeof size === 'string')) return null;
  return { answer, sizes: sizes as string[], at };
}

/** One key per quick booking and answer, so an answer is handled once. */
export function customerTyreReportKey(quickBookingId: string, report: CustomerTyreReport): string {
  return `${quickBookingId}:${report.at}`;
}

/** As printed on the tyre: 205/55/R16 → 205/55 R16, 155/R13 → 155 R13. */
export function displayCustomerTyreSize(size: string): string {
  const canonical = normalizeAssistedChatTyreSize(size) ?? size.trim().toUpperCase();
  return canonical.replace(/\/R/, ' R');
}

export function listCustomerTyreSizes(sizes: string[]): string {
  const shown = sizes.map(displayCustomerTyreSize);
  return shown.length <= 1 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

function uniqueSizes(values: string[]): string[] {
  const sizes: string[] = [];
  for (const value of values) {
    const size = normalizeAssistedChatTyreSize(value);
    if (size && !sizes.includes(size)) sizes.push(size);
  }
  return sizes;
}

export type CustomerTyreReportPlan =
  /** The draft has no size yet: fill it in. */
  | { kind: 'fill'; sizes: string[] }
  /** The draft has exactly these sizes. */
  | { kind: 'same'; sizes: string[] }
  /** The customer's sizes are among the draft's, which has more (front and rear differ). */
  | { kind: 'included'; sizes: string[] }
  /** One size on each side, and they differ: the admin can keep theirs or use the customer's. */
  | { kind: 'replace'; size: string; draftText: string }
  /** Several sizes that differ: the admin is told and edits the lines themselves. */
  | { kind: 'differs'; sizes: string[]; draftText: string }
  | { kind: 'unknown' }
  /** Nothing to do: a job without tyres, or no usable size. */
  | { kind: 'none' };

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((size) => b.includes(size));
}

export function planCustomerTyreReport(draft: AssistedChatDraft, report: CustomerTyreReport): CustomerTyreReportPlan {
  if (isAssistedChatServiceOnly(draft.serviceType)) return { kind: 'none' };
  if (report.answer === 'unknown') return { kind: 'unknown' };
  const sizes = uniqueSizes(report.sizes);
  if (sizes.length === 0) return { kind: 'none' };

  const typed = ensureBookingTyreLines(draft.tyreLines).map((line) => line.size.trim()).filter(Boolean);
  if (typed.length === 0) return { kind: 'fill', sizes };

  const draftSizes = uniqueSizes(typed);
  // Text the admin is still typing ("205/5") counts as a size of theirs: it is
  // shown as typed and never overwritten without asking.
  const unread = [...new Set(typed.filter((text) => !normalizeAssistedChatTyreSize(text)))];
  if (unread.length === 0 && sameSet(sizes, draftSizes)) return { kind: 'same', sizes };
  if (unread.length === 0 && sizes.every((size) => draftSizes.includes(size))) return { kind: 'included', sizes };

  const draftText = [...draftSizes.map(displayCustomerTyreSize), ...unread].join(', ');
  return sizes.length === 1 && draftSizes.length + unread.length === 1
    ? { kind: 'replace', size: sizes[0], draftText }
    : { kind: 'differs', sizes, draftText };
}

/** The draft's tyre lines with the customer's sizes, in order; other details and lines are kept. */
export function tyreLinesWithCustomerSizes(lines: BookingTyreLine[], sizes: string[]): BookingTyreLine[] {
  const next = ensureBookingTyreLines(lines).map((line) => ({ ...line }));
  sizes.forEach((size, index) => {
    const shown = displayCustomerTyreSize(size);
    if (next[index]) next[index] = { ...next[index], size: shown };
    else next.push(createBookingTyreLine({ id: `tyre-${index + 1}`, size: shown }));
  });
  return next;
}

/**
 * A price shown was for the old size, so it goes, as when the admin edits a
 * size. The admin's manual price stays, as it does through any re-pricing.
 */
function priceResetPatch(draft: AssistedChatDraft): Partial<AssistedChatDraft> {
  return {
    quote: null,
    priceNeedsRefresh: Boolean(draft.quote || draft.priceNeedsRefresh),
    paymentChoice: null,
    paymentLink: null,
    dispatchedRefNumber: null,
    dispatchedBookingId: null,
    savedQuoteId: null,
    savedQuoteRef: null,
  };
}

/**
 * Fills an empty draft with the customer's sizes. Every size on it is now one
 * the customer read from the sidewall, which is what the sidewall confirmation asks for.
 */
export function customerTyreFillPatch(draft: AssistedChatDraft, sizes: string[]): Partial<AssistedChatDraft> {
  return {
    tyreLines: tyreLinesWithCustomerSizes(draft.tyreLines, sizes),
    tyreConfirmedFromSidewall: true,
    ...priceResetPatch(draft),
  };
}

/** Puts the customer's one size on every tyre line that had the draft's one size. */
export function customerTyreReplacePatch(draft: AssistedChatDraft, size: string): Partial<AssistedChatDraft> {
  const shown = displayCustomerTyreSize(size);
  return {
    tyreLines: ensureBookingTyreLines(draft.tyreLines).map((line) => (line.size.trim() ? { ...line, size: shown } : { ...line })),
    tyreConfirmedFromSidewall: true,
    ...priceResetPatch(draft),
  };
}
