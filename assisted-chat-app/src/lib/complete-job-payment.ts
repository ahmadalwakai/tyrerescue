/**
 * "Complete Job" on a booking with nothing paid: staff are asked how the
 * customer paid before it is completed. Five jobs in a month had been
 * completed with no payment recorded, so the books showed finished jobs and
 * no money (found 2026-12-15).
 */

export interface CompletionPaymentSummary {
  isFullyPaid?: boolean;
  totalPence: number | null;
  paidPence: number | null;
}

export type CompletionPaymentAnswer = 'cash' | 'other' | 'not_paid';

/** What is still owed, in pence, or null when nothing need be asked. */
export function amountDueAtCompletion(summary: CompletionPaymentSummary | null | undefined): number | null {
  // An older server sends no isFullyPaid: then nothing is asked, as before.
  if (!summary || summary.isFullyPaid !== false) return null;
  if (summary.totalPence == null) return null;
  const due = summary.totalPence - (summary.paidPence ?? 0);
  return due > 1 ? due : null;
}

/** The manual payment request for an answer, or null for "not paid yet". */
export function completionPaymentRequest(answer: CompletionPaymentAnswer):
  { kind: 'full'; method: 'cash' | 'other'; note: string } | null {
  if (answer === 'cash') return { kind: 'full', method: 'cash', note: 'Paid in cash on site (asked at Complete Job)' };
  if (answer === 'other') return { kind: 'full', method: 'other', note: 'Paid by card or bank transfer (asked at Complete Job)' };
  return null;
}
