import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, paymentEvents, payments, type PaymentEvent } from '@/lib/db';

export type PaymentMethod =
  | 'cash'
  | 'card_link'
  | 'deposit_link'
  | 'manual'
  | 'unknown';

export type PaymentLinkStatus =
  | 'not_sent'
  | 'created'
  | 'sent'
  | 'opened'
  | 'paid'
  | 'failed'
  | 'expired'
  | 'unknown';

export type PaidVia =
  | 'cash'
  | 'payment_link'
  | 'manual'
  | null;

export type CanonicalPaymentState =
  | 'paid'
  | 'deposit_paid'
  | 'balance_due'
  | 'cash_to_collect'
  | 'pending'
  | 'needs_checking'
  | 'failed'
  | 'unknown';

export type PaymentReason =
  | 'evidence_paid'
  | 'paid_amount_covers_total'
  | 'deposit_paid_balance_due'
  | 'cash_unpaid'
  | 'link_created_waiting'
  | 'link_sent_waiting'
  | 'link_opened_waiting'
  | 'link_failed'
  | 'link_expired'
  | 'manual_paid'
  | 'cash_confirmed'
  | 'booking_paid_without_payment_evidence'
  | 'conflicting_fields'
  | 'missing_payment_fields'
  | 'refunded'
  | 'partially_refunded'
  | 'unknown';

export type PaymentTone = 'success' | 'warning' | 'danger' | 'neutral';

export type PaymentEventType =
  | 'link_created'
  | 'link_sent'
  | 'link_opened'
  | 'link_expired'
  | 'payment_succeeded'
  | 'payment_failed'
  | 'deposit_succeeded'
  | 'cash_confirmed'
  | 'manual_paid'
  | 'refund_created'
  | 'refund_succeeded'
  | 'payment_needs_checking';

export type PaymentEventSource =
  | 'stripe_webhook'
  | 'admin'
  | 'assisted_chat'
  | 'quick_book'
  | 'public_booking'
  | 'driver_confirmation'
  | 'system';

export type PaymentSummary = {
  state: CanonicalPaymentState;
  label: string;
  instruction: string;
  tone: PaymentTone;
  method: PaymentMethod;
  methodLabel: string;
  linkStatus: PaymentLinkStatus;
  paidVia: PaidVia;
  totalPence: number | null;
  paidPence: number | null;
  depositAmountPence: number | null;
  depositPaidPence: number | null;
  remainingBalancePence: number | null;
  amountToCollectPence: number | null;
  paymentUpdatedAt: string | null;
  depositPaidAt: string | null;
  linkSentAt: string | null;
  linkOpenedAt: string | null;
  linkExpiresAt: string | null;
  reason: PaymentReason;
  /** Confirmed refunds (refund_succeeded). paidPence is net of these. */
  refundedPence?: number | null;
  /** Driver API only: true after exact, deduplicated server ledger settlement. */
  settlementVerified?: boolean;
  /** Driver API only: cash still due, never the deposit or original price. */
  cashToCollectPence?: number | null;
};

const FINAL_INVOICE_BLOCKED_STATUSES = new Set([
  'cancelled',
  'cancelled_refund_pending',
  'payment_failed',
  'refunded',
  'refunded_partial',
]);

type JsonRecord = Record<string, unknown>;

export interface PaymentBookingInput {
  id: string;
  refNumber: string;
  status: string | null;
  paymentType: string | null;
  totalAmount: string | number | null;
  subtotal?: string | number | null;
  vatAmount?: string | number | null;
  depositAmountPence: number | null;
  remainingBalancePence: number | null;
  depositPaidAt: Date | string | null;
  stripePiId: string | null;
  stripeDepositPiId?: string | null;
}

export interface RecordPaymentEventInput {
  bookingId: string;
  bookingRef?: string | null;
  eventType: PaymentEventType;
  paymentMethod?: PaymentMethod | null;
  paidVia?: PaidVia;
  linkStatus?: PaymentLinkStatus | null;
  amountPence?: number | null;
  currency?: string | null;
  stripeSessionId?: string | null;
  stripePaymentIntentId?: string | null;
  stripeCheckoutUrl?: string | null;
  source: PaymentEventSource;
  status?: string | null;
  metadata?: JsonRecord | null;
  occurredAt?: Date | null;
  expiresAt?: Date | null;
}

export interface LegacyPaymentRow {
  id: string;
  bookingId: string | null;
  stripePiId: string;
  amount: string | number | null;
  currency: string | null;
  status: string;
  stripePayload: unknown;
  createdAt: Date | null;
  updatedAt: Date | null;
}

interface CanonicalEvent {
  eventType: PaymentEventType;
  paymentMethod: PaymentMethod | null;
  paidVia: PaidVia;
  linkStatus: PaymentLinkStatus | null;
  amountPence: number | null;
  currency: string | null;
  stripeSessionId: string | null;
  stripePaymentIntentId: string | null;
  stripeCheckoutUrl: string | null;
  source: PaymentEventSource | string;
  status: string | null;
  metadata: JsonRecord | null;
  occurredAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

let warnedMissingPaymentEventsTable = false;

const SETTLED_LIFECYCLE_STATUSES = new Set([
  'paid',
  'driver_assigned',
  'en_route',
  'arrived',
  'in_progress',
  'completed',
]);

const SUCCEEDED_PAYMENT_STATUSES = new Set(['succeeded', 'paid']);
const FAILED_PAYMENT_STATUSES = new Set(['failed', 'canceled', 'cancelled']);
const PENDING_PAYMENT_STATUSES = new Set([
  'pending',
  'processing',
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
]);

function isMissingPaymentEventsTableError(error: unknown): boolean {
  let current: unknown = error;

  while (current != null && typeof current === 'object') {
    const record = current as {
      cause?: unknown;
      code?: unknown;
      message?: unknown;
      table?: unknown;
    };
    const message = typeof record.message === 'string' ? record.message : '';

    if (
      record.code === '42P01' &&
      (record.table == null || record.table === 'payment_events')
    ) {
      return true;
    }

    if (message.includes('relation "payment_events" does not exist')) {
      return true;
    }

    current = record.cause;
  }

  return false;
}

function warnMissingPaymentEventsTable(): void {
  if (warnedMissingPaymentEventsTable) return;
  warnedMissingPaymentEventsTable = true;
  console.warn(
    'payment_events table is missing; falling back to legacy payment data until migrations are applied.',
  );
}

function toPence(value: string | number | null | undefined): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

function normalisePence(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function parseDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function payloadObject(value: unknown): JsonRecord | null {
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    return value as JsonRecord;
  }
  return null;
}

function payloadString(payload: unknown, key: string): string | null {
  const object = payloadObject(payload);
  const value = object?.[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function eventTime(event: CanonicalEvent): Date | null {
  return event.occurredAt ?? event.updatedAt ?? event.createdAt;
}

function compareEvents(a: CanonicalEvent, b: CanonicalEvent): number {
  return (eventTime(a)?.getTime() ?? 0) - (eventTime(b)?.getTime() ?? 0);
}

function latest(events: CanonicalEvent[], type: PaymentEventType): CanonicalEvent | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].eventType === type) return events[index];
  }
  return null;
}

// Rows read through a raw Neon Pool carry timestamps as strings: the
// drizzle neon-http driver replaces the package's global timestamp parsers.
function rowToCanonicalEvent(row: PaymentEvent): CanonicalEvent {
  return {
    eventType: row.eventType as PaymentEventType,
    paymentMethod: row.paymentMethod as PaymentMethod | null,
    paidVia: row.paidVia as PaidVia,
    linkStatus: row.linkStatus as PaymentLinkStatus | null,
    amountPence: row.amountPence,
    currency: row.currency,
    stripeSessionId: row.stripeSessionId,
    stripePaymentIntentId: row.stripePaymentIntentId,
    stripeCheckoutUrl: row.stripeCheckoutUrl,
    source: row.source,
    status: row.status,
    metadata: payloadObject(row.metadata),
    occurredAt: parseDate(row.occurredAt),
    expiresAt: parseDate(row.expiresAt),
    createdAt: parseDate(row.createdAt),
    updatedAt: parseDate(row.updatedAt),
  };
}

function isDepositLegacyPayment(booking: PaymentBookingInput, row: LegacyPaymentRow): boolean {
  const amountPence = toPence(row.amount) ?? 0;
  const depositPence = normalisePence(booking.depositAmountPence);
  return (
    booking.paymentType === 'deposit' ||
    booking.stripeDepositPiId === row.stripePiId ||
    (depositPence != null && amountPence > 0 && amountPence <= depositPence + 1)
  );
}

function legacyRowToCanonicalEvents(
  booking: PaymentBookingInput,
  row: LegacyPaymentRow,
): CanonicalEvent[] {
  const amountPence = toPence(row.amount);
  const stripeSessionId =
    row.stripePiId.startsWith('cs_') ? row.stripePiId : payloadString(row.stripePayload, 'sessionId');
  const stripePaymentIntentId = row.stripePiId.startsWith('pi_') ? row.stripePiId : null;
  const stripeCheckoutUrl = payloadString(row.stripePayload, 'checkoutUrl');
  const isDeposit = isDepositLegacyPayment(booking, row);
  const paymentMethod: PaymentMethod = isDeposit ? 'deposit_link' : 'card_link';
  const base = {
    paymentMethod,
    amountPence,
    currency: row.currency ?? 'gbp',
    stripeSessionId,
    stripePaymentIntentId,
    stripeCheckoutUrl,
    source: 'system',
    metadata: { legacyPaymentId: row.id, legacyPaymentStatus: row.status },
    occurredAt: parseDate(row.updatedAt) ?? parseDate(row.createdAt),
    expiresAt: null,
    createdAt: parseDate(row.createdAt),
    updatedAt: parseDate(row.updatedAt),
  } satisfies Omit<CanonicalEvent, 'eventType' | 'paidVia' | 'linkStatus' | 'status'>;

  if (SUCCEEDED_PAYMENT_STATUSES.has(row.status)) {
    return [{
      ...base,
      eventType: isDeposit ? 'deposit_succeeded' : 'payment_succeeded',
      paidVia: 'payment_link',
      linkStatus: 'paid',
      status: 'succeeded',
    }];
  }

  if (FAILED_PAYMENT_STATUSES.has(row.status)) {
    return [{
      ...base,
      eventType: 'payment_failed',
      paidVia: null,
      linkStatus: 'failed',
      status: 'failed',
    }];
  }

  if (PENDING_PAYMENT_STATUSES.has(row.status) && stripeCheckoutUrl) {
    return [{
      ...base,
      eventType: 'link_sent',
      paidVia: null,
      linkStatus: 'sent',
      status: 'pending',
    }];
  }

  return [];
}

function hasMatchingLedgerEvent(events: CanonicalEvent[], candidate: CanonicalEvent): boolean {
  return events.some((event) => {
    if (event.eventType !== candidate.eventType) return false;
    if (
      candidate.stripePaymentIntentId &&
      event.stripePaymentIntentId === candidate.stripePaymentIntentId
    ) {
      return true;
    }
    if (
      candidate.stripeSessionId &&
      event.stripeSessionId === candidate.stripeSessionId
    ) {
      return true;
    }
    const candidateLegacyId = candidate.metadata?.legacyPaymentId;
    return (
      typeof candidateLegacyId === 'string' &&
      event.metadata?.legacyPaymentId === candidateLegacyId
    );
  });
}

function inferMethod(
  booking: PaymentBookingInput,
  events: CanonicalEvent[],
): PaymentMethod {
  const paidEvent = [...events].reverse().find((event) =>
    event.eventType === 'cash_confirmed' ||
    event.eventType === 'manual_paid' ||
    event.eventType === 'deposit_succeeded' ||
    event.eventType === 'payment_succeeded' ||
    event.eventType === 'link_sent' ||
    event.eventType === 'link_created' ||
    event.eventType === 'link_opened'
  );

  if (paidEvent?.paymentMethod) return paidEvent.paymentMethod;
  if (booking.paymentType === 'cash') return 'cash';
  if (booking.paymentType === 'deposit') return 'deposit_link';
  if (booking.paymentType === 'full' || booking.paymentType === 'stripe' || booking.stripePiId) return 'card_link';
  return 'unknown';
}

function methodLabel(method: PaymentMethod): string {
  switch (method) {
    case 'cash':
      return 'Cash';
    case 'card_link':
      return 'Payment link';
    case 'deposit_link':
      return 'Deposit link';
    case 'manual':
      return 'Manual confirmation';
    case 'unknown':
    default:
      return 'Unknown';
  }
}

function amountCoversTotal(totalPence: number | null, paidPence: number): boolean {
  if (totalPence == null) return false;
  return paidPence >= Math.max(0, totalPence - 1);
}

export function isPaymentFullySettledForInvoice(
  summary: Pick<PaymentSummary, 'state' | 'totalPence' | 'paidPence' | 'amountToCollectPence'>,
  bookingStatus?: string | null,
): boolean {
  if (bookingStatus && FINAL_INVOICE_BLOCKED_STATUSES.has(bookingStatus)) return false;
  if (summary.state !== 'paid') return false;

  const paidPence = summary.paidPence ?? 0;
  if (!amountCoversTotal(summary.totalPence, paidPence)) return false;

  return summary.amountToCollectPence == null || summary.amountToCollectPence <= 1;
}

function newestEventDate(events: CanonicalEvent[]): Date | null {
  let newest: Date | null = null;
  for (const event of events) {
    const at = eventTime(event);
    if (at && (!newest || at > newest)) newest = at;
  }
  return newest;
}

const LINK_STATUS_BY_EVENT: Partial<Record<PaymentEventType, PaymentLinkStatus>> = {
  payment_failed: 'failed',
  link_expired: 'expired',
  link_opened: 'opened',
  link_sent: 'sent',
  link_created: 'created',
};

/**
 * The most recent link outcome wins: a new link created or sent after an
 * earlier attempt failed or expired is the one the customer can pay now.
 * (Events are sorted oldest first.)
 */
function latestLinkEvent(events: CanonicalEvent[]): CanonicalEvent | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (LINK_STATUS_BY_EVENT[events[index].eventType]) return events[index];
  }
  return null;
}

function linkStatusFromEvents(
  events: CanonicalEvent[],
  hasPaidOnlineEvidence: boolean,
): PaymentLinkStatus {
  if (hasPaidOnlineEvidence) return 'paid';
  const link = latestLinkEvent(events);
  if (link) return LINK_STATUS_BY_EVENT[link.eventType]!;
  return events.length > 0 ? 'unknown' : 'not_sent';
}

function summaryText(input: {
  state: CanonicalPaymentState;
  reason: PaymentReason;
  amountToCollectPence: number | null;
  linkStatus: PaymentLinkStatus;
}): { label: string; instruction: string; tone: PaymentTone } {
  switch (input.state) {
    case 'paid':
      return { label: 'Paid', instruction: 'No payment to collect.', tone: 'success' };
    case 'balance_due':
    case 'deposit_paid':
      return {
        label: 'Deposit paid - balance due',
        instruction: 'Collect the remaining balance before fitting.',
        tone: 'warning',
      };
    case 'cash_to_collect':
      return {
        label: 'Cash to collect',
        instruction: 'Collect cash from the customer before completion.',
        tone: 'warning',
      };
    case 'pending':
      return {
        label:
          input.linkStatus === 'opened'
            ? 'Payment link opened'
            : input.linkStatus === 'sent'
              ? 'Payment link sent'
              : 'Payment pending',
        instruction: 'Payment has not been confirmed yet.',
        tone: 'warning',
      };
    case 'failed':
      return { label: 'Payment failed', instruction: 'Call admin before fitting.', tone: 'danger' };
    case 'needs_checking':
      if (input.reason === 'refunded' || input.reason === 'partially_refunded') {
        return {
          label: input.reason === 'refunded' ? 'Refunded' : 'Partially refunded',
          instruction: 'Do not collect payment. Check with admin.',
          tone: 'warning',
        };
      }
      return { label: 'Payment needs checking', instruction: 'Confirm payment with admin.', tone: 'warning' };
    case 'unknown':
    default:
      return { label: 'Payment unknown', instruction: 'Check payment with admin.', tone: 'neutral' };
  }
}

async function selectPaymentEventsForBooking(bookingId: string): Promise<PaymentEvent[]> {
  try {
    return await db
      .select()
      .from(paymentEvents)
      .where(eq(paymentEvents.bookingId, bookingId))
      .orderBy(paymentEvents.createdAt);
  } catch (error) {
    if (isMissingPaymentEventsTableError(error)) {
      warnMissingPaymentEventsTable();
      return [];
    }

    throw error;
  }
}

async function selectPaymentEventsForBookings(bookingIds: string[]): Promise<PaymentEvent[]> {
  try {
    return await db
      .select()
      .from(paymentEvents)
      .where(inArray(paymentEvents.bookingId, bookingIds))
      .orderBy(paymentEvents.createdAt);
  } catch (error) {
    if (isMissingPaymentEventsTableError(error)) {
      warnMissingPaymentEventsTable();
      return [];
    }

    throw error;
  }
}

async function selectLegacyPaymentRowsForBooking(bookingId: string): Promise<LegacyPaymentRow[]> {
  return db
    .select({
      id: payments.id,
      bookingId: payments.bookingId,
      stripePiId: payments.stripePiId,
      amount: payments.amount,
      currency: payments.currency,
      status: payments.status,
      stripePayload: payments.stripePayload,
      createdAt: payments.createdAt,
      updatedAt: payments.updatedAt,
    })
    .from(payments)
    .where(eq(payments.bookingId, bookingId));
}

async function selectLegacyPaymentRowsForBookings(bookingIds: string[]): Promise<LegacyPaymentRow[]> {
  return db
    .select({
      id: payments.id,
      bookingId: payments.bookingId,
      stripePiId: payments.stripePiId,
      amount: payments.amount,
      currency: payments.currency,
      status: payments.status,
      stripePayload: payments.stripePayload,
      createdAt: payments.createdAt,
      updatedAt: payments.updatedAt,
    })
    .from(payments)
    .where(inArray(payments.bookingId, bookingIds));
}

export function buildPaymentSummary(
  booking: PaymentBookingInput,
  eventRows: PaymentEvent[],
  legacyPaymentRows: LegacyPaymentRow[] = [],
): PaymentSummary {
  const ledgerEvents = eventRows.map(rowToCanonicalEvent);
  const fallbackEvents = legacyPaymentRows
    .flatMap((row) => legacyRowToCanonicalEvents(booking, row))
    .filter((event) => !hasMatchingLedgerEvent(ledgerEvents, event));
  const events = [...ledgerEvents, ...fallbackEvents].sort(compareEvents);

  const totalPence = toPence(booking.totalAmount);
  const depositAmountPence = normalisePence(booking.depositAmountPence);
  // Every manual receipt is a separate collection (e.g. two part cash
  // payments), so all of them count, not only the latest one.
  const manualReceipts = events.filter((event) =>
    event.eventType === 'manual_paid' || event.eventType === 'cash_confirmed');
  const latestManualReceipt = manualReceipts.at(-1) ?? null;
  const fullPaidEvents = events.filter((event) => event.eventType === 'payment_succeeded');
  const depositEvents = events.filter((event) => event.eventType === 'deposit_succeeded');
  const onlinePaidEvents = [...fullPaidEvents, ...depositEvents];
  const needsCheckingEvent = latest(events, 'payment_needs_checking');
  // Only the newest link outcome counts: a later link supersedes an earlier
  // failed or expired attempt.
  const latestLink = latestLinkEvent(events);
  const failedEvent = latestLink?.eventType === 'payment_failed' ? latestLink : null;
  const expiredEvent = latestLink?.eventType === 'link_expired' ? latestLink : null;

  const fullPaidPence = fullPaidEvents.reduce((sum, event) => sum + (event.amountPence ?? 0), 0);
  const depositPaidPenceFromEvents = depositEvents.reduce((sum, event) => sum + (event.amountPence ?? 0), 0);
  const manualReceiptPence = manualReceipts.reduce((sum, event) => sum + (event.amountPence ?? 0), 0);
  const collectedPence = fullPaidPence + depositPaidPenceFromEvents + manualReceiptPence;
  const refundedPence = events
    .filter((event) => event.eventType === 'refund_succeeded')
    .reduce((sum, event) => sum + (event.amountPence ?? 0), 0);
  const totalPaidPence = Math.max(0, collectedPence - refundedPence);
  const hasPaidOnlineEvidence = onlinePaidEvents.length > 0 || fullPaidPence > 0 || depositPaidPenceFromEvents > 0;
  const linkStatus = linkStatusFromEvents(events, hasPaidOnlineEvidence);
  const method = inferMethod(booking, events);

  const bookingDepositPaidAt = parseDate(booking.depositPaidAt);
  const firstDepositEvent = depositEvents[0] ?? null;
  const depositPaidAt = firstDepositEvent ? eventTime(firstDepositEvent) : bookingDepositPaidAt;
  const depositPaidPence =
    depositPaidPenceFromEvents > 0
      ? depositPaidPenceFromEvents
      : bookingDepositPaidAt
        ? normalisePence(booking.depositAmountPence)
        : null;

  const explicitRemaining = normalisePence(booking.remainingBalancePence);
  const inferredRemaining =
    totalPence != null && depositPaidPence != null
      ? Math.max(0, totalPence - depositPaidPence)
      : null;
  const remainingBalancePence = explicitRemaining ?? inferredRemaining;
  const paidPence = totalPaidPence > 0 ? totalPaidPence : null;

  let state: CanonicalPaymentState = 'unknown';
  let reason: PaymentReason = 'unknown';
  let paidVia: PaidVia = null;
  let amountToCollectPence: number | null = totalPence;

  if (refundedPence > 0) {
    // Money went back to the customer: never invite another collection, and
    // never show the booking as plainly paid.
    state = 'needs_checking';
    reason = refundedPence >= collectedPence ? 'refunded' : 'partially_refunded';
    amountToCollectPence = 0;
  } else if (latestManualReceipt) {
    // A staff confirmation still settles the booking whatever its amount
    // (today every writer records the full total). Amount-aware part
    // payments arrive with the payment ledger, together with an entry point
    // that records them.
    state = 'paid';
    reason = latestManualReceipt.eventType === 'cash_confirmed' ? 'cash_confirmed' : 'manual_paid';
    paidVia = latestManualReceipt.eventType === 'cash_confirmed' ? 'cash' : 'manual';
    amountToCollectPence = 0;
  } else if (amountCoversTotal(totalPence, totalPaidPence)) {
    state = 'paid';
    reason = 'paid_amount_covers_total';
    paidVia = 'payment_link';
    amountToCollectPence = 0;
  } else if (depositPaidPence != null && depositPaidPence > 0 && (remainingBalancePence ?? 0) > 0) {
    state = 'balance_due';
    reason = 'deposit_paid_balance_due';
    paidVia = 'payment_link';
    amountToCollectPence = remainingBalancePence;
  } else if (failedEvent) {
    state = 'failed';
    reason = 'link_failed';
    amountToCollectPence = totalPence == null ? null : Math.max(0, totalPence - totalPaidPence);
  } else if (expiredEvent) {
    state = 'needs_checking';
    reason = 'link_expired';
    amountToCollectPence = totalPence == null ? null : Math.max(0, totalPence - totalPaidPence);
  } else if (needsCheckingEvent) {
    state = 'needs_checking';
    reason = needsCheckingEvent.metadata?.reason === 'booking_lifecycle_without_payment_evidence'
      ? 'booking_paid_without_payment_evidence'
      : 'conflicting_fields';
    amountToCollectPence = totalPence == null ? null : Math.max(0, totalPence - totalPaidPence);
  } else if (method === 'cash') {
    state = 'cash_to_collect';
    reason = 'cash_unpaid';
    amountToCollectPence = totalPence;
  } else if (linkStatus === 'opened') {
    state = 'pending';
    reason = 'link_opened_waiting';
    amountToCollectPence = totalPence == null ? null : Math.max(0, totalPence - totalPaidPence);
  } else if (linkStatus === 'sent') {
    state = 'pending';
    reason = 'link_sent_waiting';
    amountToCollectPence = totalPence == null ? null : Math.max(0, totalPence - totalPaidPence);
  } else if (booking.status != null && SETTLED_LIFECYCLE_STATUSES.has(booking.status)) {
    state = 'needs_checking';
    reason = 'booking_paid_without_payment_evidence';
    amountToCollectPence = totalPence;
  } else if (linkStatus === 'created' || booking.stripePiId || booking.paymentType === 'full' || booking.paymentType === 'stripe' || booking.paymentType === 'deposit') {
    state = 'pending';
    reason = 'link_created_waiting';
    amountToCollectPence = totalPence == null ? null : Math.max(0, totalPence - totalPaidPence);
  } else if (totalPence == null) {
    state = 'unknown';
    reason = 'missing_payment_fields';
    amountToCollectPence = null;
  }

  const text = summaryText({ state, reason, amountToCollectPence, linkStatus });
  const linkSent = latest(events, 'link_sent');
  const linkOpened = latest(events, 'link_opened');
  const linkExpiringEvent = [...events].reverse().find((event) => event.expiresAt != null) ?? null;

  return {
    state,
    label: text.label,
    instruction: text.instruction,
    tone: text.tone,
    method,
    methodLabel: methodLabel(method),
    linkStatus: state === 'paid' && paidVia === 'payment_link' ? 'paid' : linkStatus,
    paidVia,
    totalPence,
    paidPence,
    depositAmountPence,
    depositPaidPence,
    remainingBalancePence,
    amountToCollectPence,
    paymentUpdatedAt: toIso(newestEventDate(events)),
    depositPaidAt: toIso(depositPaidAt),
    linkSentAt: toIso(linkSent ? eventTime(linkSent) : null),
    linkOpenedAt: toIso(linkOpened ? eventTime(linkOpened) : null),
    linkExpiresAt: toIso(linkExpiringEvent?.expiresAt ?? null),
    reason,
    refundedPence: refundedPence > 0 ? refundedPence : null,
  };
}

/**
 * Driver settlement is deliberately stricter than legacy administrative copy.
 * Booking lifecycle, an opened link, or a deposit timestamp cannot prove that
 * the final booking price was paid. Only confirmed, deduplicated GBP receipts
 * count, and a refunded/closed booking must never invite another collection.
 */
export function buildDriverPaymentSummary(
  booking: PaymentBookingInput,
  eventRows: PaymentEvent[],
  legacyPaymentRows: LegacyPaymentRow[] = [],
): PaymentSummary {
  const ownedRows = eventRows.filter((row) => row.bookingId === booking.id &&
    (row.bookingRef == null || row.bookingRef === booking.refNumber));
  const ledgerEvents = ownedRows.map(rowToCanonicalEvent);
  const legacyEvents = legacyPaymentRows
    .filter((row) => row.bookingId === booking.id)
    .flatMap((row) => legacyRowToCanonicalEvents(booking, row))
    .filter((event) => !hasMatchingLedgerEvent(ledgerEvents, event));
  const allEvents = [...ledgerEvents, ...legacyEvents].sort(compareEvents);
  const base = buildPaymentSummary(booking, ownedRows, legacyPaymentRows.filter((row) => row.bookingId === booking.id));
  const confirmed = new Set(['succeeded', 'paid']);
  const receiptTypes = new Set(['payment_succeeded', 'deposit_succeeded', 'cash_confirmed', 'manual_paid']);
  const seenReceipts = new Set<string>();
  const seenRefunds = new Set<string>();
  const receiptAmounts = new Map<string, number>();
  const refundAmounts = new Map<string, number>();
  let receivedPence = 0;
  let refundedPence = 0;
  let hasUnresolvedRefund = false;
  let hasInvalidReceipt = false;
  let paidVia: PaidVia = null;

  for (const event of allEvents) {
    const isRefund = event.eventType === 'refund_created' || event.eventType === 'refund_succeeded';
    if (!receiptTypes.has(event.eventType) && !isRefund) continue;
    if (isRefund && event.eventType === 'refund_created' && !confirmed.has(event.status ?? '')) {
      hasUnresolvedRefund = true;
      continue;
    }
    const validAmount = Number.isSafeInteger(event.amountPence) && (event.amountPence ?? 0) > 0;
    const valid = confirmed.has(event.status ?? '') && event.currency?.toLowerCase() === 'gbp' && validAmount;
    if (!valid) {
      // Manual/cash confirmations are claims that collection already happened.
      // Missing legacy status or money cannot safely mean "collect it again".
      if (isRefund) hasUnresolvedRefund = true;
      else if (confirmed.has(event.status ?? '') ||
          event.eventType === 'cash_confirmed' || event.eventType === 'manual_paid') hasInvalidReceipt = true;
      continue;
    }
    const stripeEventId = typeof event.metadata?.stripeEventId === 'string' ? event.metadata.stripeEventId : null;
    const refundId = typeof event.metadata?.stripeRefundId === 'string'
      ? event.metadata.stripeRefundId
      : typeof event.metadata?.refundId === 'string' ? event.metadata.refundId : null;
    // Checkout/session and PaymentIntent receipts for the same charge count once.
    // Amount is deliberately absent from the identity: conflicting duplicates
    // cannot turn a partial receipt into a paid booking.
    const identity = isRefund
      ? refundId ?? stripeEventId ?? `${event.stripePaymentIntentId ?? event.stripeSessionId ?? 'refund'}:${eventTime(event)?.toISOString() ?? 'unknown'}`
      : event.stripePaymentIntentId ?? event.stripeSessionId ?? stripeEventId ??
        `${event.eventType}:${event.source}:${eventTime(event)?.toISOString() ?? 'unknown'}`;
    const aliases = isRefund ? [identity] : [identity, event.stripePaymentIntentId, event.stripeSessionId, stripeEventId]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    const seen = isRefund ? seenRefunds : seenReceipts;
    const amounts = isRefund ? refundAmounts : receiptAmounts;
    if (aliases.some((value) => seen.has(value))) {
      if (aliases.some((value) => amounts.has(value) && amounts.get(value) !== event.amountPence)) {
        if (isRefund) hasUnresolvedRefund = true;
        else hasInvalidReceipt = true;
      }
      for (const alias of aliases) seen.add(alias);
      continue;
    }
    for (const alias of aliases) {
      seen.add(alias);
      amounts.set(alias, event.amountPence!);
    }
    if (isRefund) refundedPence += event.amountPence!;
    else {
      receivedPence += event.amountPence!;
      paidVia = event.eventType === 'manual_paid' ? 'manual'
        : event.eventType === 'cash_confirmed' ? 'cash' : 'payment_link';
    }
  }

  const totalPence = base.totalPence;
  const netPaidPence = Math.max(0, receivedPence - refundedPence);
  const validTotal = Number.isSafeInteger(totalPence) && (totalPence ?? 0) > 0;
  const blocked = booking.status != null && FINAL_INVOICE_BLOCKED_STATUSES.has(booking.status);
  const refundNeedsReview = hasUnresolvedRefund || refundedPence > 0;
  const exactSettlement = validTotal && Number.isSafeInteger(netPaidPence) &&
    netPaidPence >= totalPence! && !blocked && !refundNeedsReview && !hasInvalidReceipt;
  const remaining = validTotal ? Math.max(0, totalPence! - netPaidPence) : null;
  const cashBooking = booking.paymentType === 'cash';
  const requiresReview = blocked || refundNeedsReview || hasInvalidReceipt || !validTotal;
  const state: CanonicalPaymentState = exactSettlement ? 'paid'
    : requiresReview ? 'needs_checking'
    : cashBooking ? 'cash_to_collect'
    : base.state === 'failed' ? 'failed' : 'pending';
  const reason: PaymentReason = exactSettlement
    ? paidVia === 'cash' ? 'cash_confirmed' : paidVia === 'manual' ? 'manual_paid' : 'paid_amount_covers_total'
    : requiresReview ? 'conflicting_fields'
    : cashBooking ? 'cash_unpaid'
    : base.state === 'paid' || base.state === 'balance_due' || base.state === 'deposit_paid'
      ? 'booking_paid_without_payment_evidence' : base.reason;
  const amountToCollectPence = requiresReview ? null : exactSettlement ? 0 : remaining;
  const text = summaryText({ state, reason, amountToCollectPence, linkStatus: base.linkStatus });

  return {
    ...base,
    ...text,
    state,
    reason,
    method: cashBooking ? 'cash' : base.method,
    methodLabel: cashBooking ? 'Cash' : base.methodLabel,
    paidVia: netPaidPence > 0 ? paidVia : null,
    paidPence: netPaidPence,
    remainingBalancePence: remaining,
    amountToCollectPence,
    settlementVerified: exactSettlement,
    cashToCollectPence: cashBooking && !requiresReview && !exactSettlement ? remaining : null,
  };
}

export async function getBookingPaymentSummary(
  booking: PaymentBookingInput,
  options?: { audience: 'driver' },
): Promise<PaymentSummary> {
  const [events, legacyRows] = await Promise.all([
    selectPaymentEventsForBooking(booking.id),
    selectLegacyPaymentRowsForBooking(booking.id),
  ]);

  return options?.audience === 'driver'
    ? buildDriverPaymentSummary(booking, events, legacyRows)
    : buildPaymentSummary(booking, events, legacyRows);
}

/** Money in: a card or link payment, a deposit, or cash or another manual receipt. */
const COLLECTION_EVENTS = new Set<PaymentEventType>(['payment_succeeded', 'deposit_succeeded', 'manual_paid', 'cash_confirmed']);

export interface WindowCollection {
  collectedPence: number;
  refundedPence: number;
  /** How many payments arrived in the window. */
  payments: number;
}

/**
 * The money one booking brought in during [from, to): its payments and
 * receipts timed in the window, and the refunds paid out in it. Events are
 * read the same way as buildPaymentSummary, so a day's total and the
 * booking's own "Paid" figure never disagree.
 */
export function collectedInWindow(
  booking: PaymentBookingInput,
  eventRows: PaymentEvent[],
  legacyPaymentRows: LegacyPaymentRow[],
  from: Date,
  to: Date,
): WindowCollection {
  const ledgerEvents = eventRows.map(rowToCanonicalEvent);
  // A Stripe payment the ledger already holds is never counted again from an
  // older payments row, whatever type that row was read as (a balance paid
  // by link can look like a deposit there).
  const ledgerPaymentIds = new Set(ledgerEvents
    .filter((event) => COLLECTION_EVENTS.has(event.eventType))
    .flatMap((event) => [event.stripePaymentIntentId, event.stripeSessionId])
    .filter((id): id is string => Boolean(id)));
  const fallbackEvents = legacyPaymentRows
    .flatMap((row) => legacyRowToCanonicalEvents(booking, row))
    .filter((event) => !hasMatchingLedgerEvent(ledgerEvents, event))
    .filter((event) => !(COLLECTION_EVENTS.has(event.eventType) && (
      (event.stripePaymentIntentId && ledgerPaymentIds.has(event.stripePaymentIntentId))
      || (event.stripeSessionId && ledgerPaymentIds.has(event.stripeSessionId)))));
  const result: WindowCollection = { collectedPence: 0, refundedPence: 0, payments: 0 };
  for (const event of [...ledgerEvents, ...fallbackEvents]) {
    const at = eventTime(event);
    if (!at || at.getTime() < from.getTime() || at.getTime() >= to.getTime()) continue;
    if (COLLECTION_EVENTS.has(event.eventType)) {
      result.collectedPence += Math.max(0, event.amountPence ?? 0);
      result.payments += 1;
    } else if (event.eventType === 'refund_succeeded') {
      result.refundedPence += Math.max(0, event.amountPence ?? 0);
    }
  }
  return result;
}

export interface DayCollection extends WindowCollection {
  /** Collected minus refunded, never below zero. */
  netPence: number;
  bookings: number;
}

/**
 * Everything collected in [from, to) across bookings, optionally for one
 * source app. Only bookings with a payment row in the window are read.
 */
export async function getCollectedForWindow(
  from: Date,
  to: Date,
  sourceApp: string | null,
): Promise<DayCollection> {
  // Starts from the window's payment rows (a handful a day), not from every booking.
  const candidates = await db.execute(sql`
    SELECT b.id, b.ref_number, b.status, b.payment_type, b.total_amount, b.subtotal, b.vat_amount,
      b.deposit_amount_pence, b.remaining_balance_pence, b.deposit_paid_at, b.stripe_pi_id, b.stripe_deposit_pi_id
    FROM bookings b
    WHERE (${sourceApp}::text IS NULL OR b.source_app = ${sourceApp})
      AND b.id IN (
        SELECT e.booking_id FROM payment_events e
        WHERE e.booking_id IS NOT NULL
          AND e.event_type IN ('payment_succeeded', 'deposit_succeeded', 'manual_paid', 'cash_confirmed', 'refund_succeeded')
          AND coalesce(e.occurred_at, e.updated_at, e.created_at) >= ${from.toISOString()}::timestamptz
          AND coalesce(e.occurred_at, e.updated_at, e.created_at) < ${to.toISOString()}::timestamptz
        UNION
        SELECT p.booking_id FROM payments p
        WHERE p.booking_id IS NOT NULL
          AND coalesce(p.updated_at, p.created_at) >= ${from.toISOString()}::timestamptz
          AND coalesce(p.updated_at, p.created_at) < ${to.toISOString()}::timestamptz
      )
  `);
  type CandidateRow = {
    id: string; ref_number: string; status: string | null; payment_type: string | null;
    total_amount: string | null; subtotal: string | null; vat_amount: string | null;
    deposit_amount_pence: number | null; remaining_balance_pence: number | null;
    deposit_paid_at: string | Date | null; stripe_pi_id: string | null; stripe_deposit_pi_id: string | null;
  };
  const bookingInputs: PaymentBookingInput[] = (candidates.rows as unknown as CandidateRow[]).map((row) => ({
    id: row.id,
    refNumber: row.ref_number,
    status: row.status,
    paymentType: row.payment_type,
    totalAmount: row.total_amount,
    subtotal: row.subtotal,
    vatAmount: row.vat_amount,
    depositAmountPence: row.deposit_amount_pence,
    remainingBalancePence: row.remaining_balance_pence,
    depositPaidAt: row.deposit_paid_at,
    stripePiId: row.stripe_pi_id,
    stripeDepositPiId: row.stripe_deposit_pi_id,
  }));
  const total: DayCollection = { collectedPence: 0, refundedPence: 0, payments: 0, netPence: 0, bookings: 0 };
  if (bookingInputs.length === 0) return total;

  const ids = bookingInputs.map((booking) => booking.id);
  const [eventRows, legacyRows] = await Promise.all([
    selectPaymentEventsForBookings(ids),
    selectLegacyPaymentRowsForBookings(ids),
  ]);
  for (const booking of bookingInputs) {
    const window = collectedInWindow(
      booking,
      eventRows.filter((event) => event.bookingId === booking.id),
      legacyRows.filter((row) => row.bookingId === booking.id),
      from,
      to,
    );
    total.collectedPence += window.collectedPence;
    total.refundedPence += window.refundedPence;
    total.payments += window.payments;
    if (window.collectedPence > 0 || window.refundedPence > 0) total.bookings += 1;
  }
  total.netPence = Math.max(0, total.collectedPence - total.refundedPence);
  return total;
}

export async function getBookingPaymentSummaryMap(
  bookingInputs: PaymentBookingInput[],
  options?: { audience: 'driver' },
): Promise<Map<string, PaymentSummary>> {
  const ids = Array.from(new Set(bookingInputs.map((booking) => booking.id).filter(Boolean)));
  const result = new Map<string, PaymentSummary>();
  if (ids.length === 0) return result;

  const [eventRows, legacyRows] = await Promise.all([
    selectPaymentEventsForBookings(ids),
    selectLegacyPaymentRowsForBookings(ids),
  ]);

  const eventsByBooking = new Map<string, PaymentEvent[]>();
  for (const event of eventRows) {
    if (!event.bookingId) continue;
    const list = eventsByBooking.get(event.bookingId) ?? [];
    list.push(event);
    eventsByBooking.set(event.bookingId, list);
  }

  const legacyByBooking = new Map<string, LegacyPaymentRow[]>();
  for (const row of legacyRows) {
    if (!row.bookingId) continue;
    const list = legacyByBooking.get(row.bookingId) ?? [];
    list.push(row);
    legacyByBooking.set(row.bookingId, list);
  }

  for (const booking of bookingInputs) {
    result.set(
      booking.id,
      (options?.audience === 'driver' ? buildDriverPaymentSummary : buildPaymentSummary)(
        booking,
        eventsByBooking.get(booking.id) ?? [],
        legacyByBooking.get(booking.id) ?? [],
      ),
    );
  }

  return result;
}

function metadataStripeEventId(metadata: JsonRecord | null | undefined): string | null {
  return metadataString(metadata, 'stripeEventId');
}

function metadataString(metadata: JsonRecord | null | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

const MANUAL_RECEIPT_EVENTS = new Set<PaymentEventType>(['manual_paid', 'cash_confirmed']);

export async function recordPaymentEvent(input: RecordPaymentEventInput): Promise<void> {
  try {
    const stripeEventId = metadataStripeEventId(input.metadata);
    const duplicateChecks: SQL[] = [
      eq(paymentEvents.bookingId, input.bookingId),
      eq(paymentEvents.eventType, input.eventType),
    ];

    const stripeRefundId = metadataString(input.metadata, 'stripeRefundId');
    const idempotencyKey = metadataString(input.metadata, 'idempotencyKey');
    let deduplicate = true;
    if (stripeRefundId) {
      // Several partial refunds can share one PaymentIntent; each refund is
      // its own event.
      duplicateChecks.push(sql`${paymentEvents.metadata}->>'stripeRefundId' = ${stripeRefundId}`);
    } else if (input.stripePaymentIntentId) {
      duplicateChecks.push(eq(paymentEvents.stripePaymentIntentId, input.stripePaymentIntentId));
    } else if (input.stripeSessionId) {
      duplicateChecks.push(eq(paymentEvents.stripeSessionId, input.stripeSessionId));
    } else if (stripeEventId) {
      duplicateChecks.push(sql`${paymentEvents.metadata}->>'stripeEventId' = ${stripeEventId}`);
    } else if (idempotencyKey) {
      duplicateChecks.push(sql`${paymentEvents.metadata}->>'idempotencyKey' = ${idempotencyKey}`);
    } else if (MANUAL_RECEIPT_EVENTS.has(input.eventType)) {
      // Each manual receipt is a separate collection (part payments), so
      // "same booking, type and source" is not a duplicate. Callers that can
      // retry must pass metadata.idempotencyKey.
      deduplicate = false;
    } else {
      duplicateChecks.push(eq(paymentEvents.source, input.source));
    }

    if (deduplicate) {
      const [existing] = await db
        .select({ id: paymentEvents.id })
        .from(paymentEvents)
        .where(and(...duplicateChecks))
        .orderBy(desc(paymentEvents.createdAt))
        .limit(1);

      if (existing) return;
    }

    await db.insert(paymentEvents).values({
      bookingId: input.bookingId,
      bookingRef: input.bookingRef ?? null,
      eventType: input.eventType,
      paymentMethod: input.paymentMethod ?? null,
      paidVia: input.paidVia ?? null,
      linkStatus: input.linkStatus ?? null,
      amountPence: normalisePence(input.amountPence) ?? null,
      currency: input.currency?.toLowerCase() ?? 'gbp',
      stripeSessionId: input.stripeSessionId ?? null,
      stripePaymentIntentId: input.stripePaymentIntentId ?? null,
      stripeCheckoutUrl: input.stripeCheckoutUrl ?? null,
      source: input.source,
      status: input.status ?? null,
      metadata: input.metadata ?? null,
      occurredAt: input.occurredAt ?? new Date(),
      expiresAt: input.expiresAt ?? null,
      updatedAt: new Date(),
    }).onConflictDoNothing();
  } catch (error) {
    if (isMissingPaymentEventsTableError(error)) {
      warnMissingPaymentEventsTable();
      return;
    }

    throw error;
  }
}
