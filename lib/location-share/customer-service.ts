/**
 * The service choice on the customer's location link.
 *
 * A link made by staff or by the AI receptionist was a tyre fitting unless
 * staff chose otherwise, and the customer had no way to say they only needed a
 * puncture repair. The page now asks first: a new tyre or a puncture repair.
 * The answer is sent with the location and becomes the quote's service, so the
 * tyre size step, the price and the booking all follow it.
 *
 * Only these two are offered, and only on a quote that is one of them: an
 * assessment or a locking wheel nut job was chosen by staff and is kept.
 *
 * A choice that changes the job is also kept on the quote's price breakdown.
 * Assisted Chat does not know of it: its draft keeps the service it had when
 * the link was sent and sends that with every price, quote and dispatch, which
 * would undo the customer's choice without anyone noticing. Such an edit is
 * refused, and staff are told what the customer chose and what to do, unless
 * it says staff meant it (checkStaffServiceChange). A customer who keeps the
 * job staff quoted leaves nothing to undo, so staff can still change it.
 */

import { isPlaceholderCustomerName } from '@/lib/customer-greeting';

export const CUSTOMER_SERVICES = ['fit', 'repair'] as const;
export type CustomerService = typeof CUSTOMER_SERVICES[number];

/** Whether the page asks this quote's customer to choose. */
export function customerCanChooseService(serviceType: string | null | undefined): boolean {
  return serviceType == null || serviceType === 'fit' || serviceType === 'repair';
}

/** The customer's choice when it applies to this quote, otherwise null (the quote keeps its service). */
export function appliedCustomerService(
  serviceType: string | null | undefined,
  chosen: CustomerService | null | undefined,
): CustomerService | null {
  return chosen && customerCanChooseService(serviceType) ? chosen : null;
}

/** How the staff alert names the choice. */
export function customerServicePhrase(service: CustomerService): string {
  return service === 'repair' ? 'a puncture repair' : 'a new tyre';
}

/** Assisted Chat's reason for a locking wheel nut charge. */
const LOCKING_NUT_REASON = 'Locking wheel nut removal';

/**
 * Whether the quote's admin adjustment still stands once the customer's
 * choice changed its service: a locking wheel nut charge does, whatever the
 * job; a price staff set by hand was for the other job, and goes.
 */
export function keepsAdjustmentThroughServiceChange(reason: string | null | undefined): boolean {
  return reason === LOCKING_NUT_REASON;
}

/** Where the choice is kept on the quote's price breakdown. */
export const CUSTOMER_SERVICE_KEY = 'customerService';

/** A refused edit rings every staff iPhone at most once in this time, for the same quote and service. */
export const SERVICE_ALERT_GAP_MS = 10 * 60 * 1000;

/**
 * In between, the admin who made the edit is told on their own iPhone, at most
 * once in this time. The released app shows a refused "Get Price" only inside
 * its closed breakdown, so the alert is how they learn of the refusal, each
 * time they try again.
 */
export const STAFF_ALERT_GAP_MS = 30 * 1000;

export interface CustomerServiceChoice {
  service: CustomerService;
  at: string;
  /** The last refused edit every staff iPhone was alerted to: the service it asked for, and when. */
  warned?: { service: string; at: string };
  /** The last admin told of a refused edit on their own iPhone, and when. */
  told?: { user: string; at: string };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function readCustomerServiceChoice(breakdown: unknown): CustomerServiceChoice | null {
  const choice = asRecord(asRecord(breakdown)?.[CUSTOMER_SERVICE_KEY]);
  if (!choice) return null;
  const { service, at } = choice;
  if (service !== 'fit' && service !== 'repair') return null;
  if (typeof at !== 'string') return null;
  const warned = asRecord(choice.warned);
  const told = asRecord(choice.told);
  return {
    service,
    at,
    ...(warned && typeof warned.service === 'string' && typeof warned.at === 'string'
      ? { warned: { service: warned.service, at: warned.at } }
      : {}),
    ...(told && typeof told.user === 'string' && typeof told.at === 'string'
      ? { told: { user: told.user, at: told.at } }
      : {}),
  };
}

export function recordCustomerServiceChoice(breakdown: unknown, service: CustomerService, now: Date): Record<string, unknown> {
  return { ...asRecord(breakdown), [CUSTOMER_SERVICE_KEY]: { service, at: now.toISOString() } };
}

/**
 * Carry the customer's choice onto a rebuilt price breakdown. Repricing builds
 * the breakdown afresh, which would otherwise drop it.
 */
export function withCustomerServiceChoice<T extends object>(breakdown: T, previous: unknown): T {
  const choice = readCustomerServiceChoice(previous);
  return choice ? { ...breakdown, [CUSTOMER_SERVICE_KEY]: choice } : breakdown;
}

/** The names of the services in Assisted Chat's service list, so staff find the one meant. */
const STAFF_SERVICE_LABELS: Record<string, string> = {
  fit: 'Replacement tyre',
  repair: 'Tyre repair',
  locking_nut: 'Locking wheel nut removal',
  assess: 'Unknown / inspection required',
};

export type StaffServiceCheck =
  | { ok: true }
  | {
      ok: false;
      /** The service the customer chose. */
      chosen: CustomerService;
      /** The answer to the refused edit, which the app shows. */
      message: string;
      /** The alert for every staff iPhone, or null when this same edit rang them a moment ago. */
      broadcast: { title: string; body: string } | null;
      /** Otherwise the alert for the iPhone of the admin who made the edit, or null when they were told a moment ago. */
      direct: { title: string; body: string; user: string } | null;
      /** The choice as kept on the quote after this refusal, or null when it stays as it is. */
      record: CustomerServiceChoice | null;
    };

/** The customer as staff alerts name them: never a placeholder such as "Walk-in customer", or a phone number. */
export function customerForStaff(customerName: string | null | undefined): string {
  return isPlaceholderCustomerName(customerName) ? 'The customer' : (customerName ?? '').trim();
}

/**
 * What staff do in Assisted Chat to price the job the customer chose, in the
 * app's own words. Choosing the service in Tyre keeps the draft's tyres, whose
 * number was counted for the other job, so the number on the quote is given.
 * Each tyre in Tyre has its own Quantity (Tyres to repair), at least 1, and the
 * quote adds them up. So a draft with more tyres than the quote is told to
 * remove the extra ones, and one with several but no more to make them add up.
 * When how many the draft has is not known (cards null), the steps hold for
 * any number. Quick entry sets a replacement unless its text says repair. A
 * staff alert is clipped at 320 characters (lib/notifications/admin-ops-push.ts),
 * so the steps are kept short.
 */
function staffSteps(chosen: CustomerService, tyres: number, cards: number | null): string {
  const count = `${tyres} ${tyres === 1 ? 'tyre' : 'tyres'}`;
  const thenPrice = 'press Get Price or Refresh Price on the main screen.';
  const repair = chosen === 'repair';
  const select = repair ? 'Tyre repair' : 'Replacement tyre';
  const field = repair ? 'Tyres to repair' : 'the Quantity';
  const quickEntry = repair ? ' Quick entry needs the word repair.' : '';
  if (cards === null) {
    return tyres === 1
      ? `In Tyre, select ${select}, keep one tyre and set ${field} to 1, then ${thenPrice}${quickEntry}`
      : `In Tyre, select ${select}, keep up to ${tyres} tyres and make ${field} add up to ${tyres}, then ${thenPrice}${quickEntry}`;
  }
  if (cards > tyres) {
    return `In Tyre, select ${select}, remove extra tyres and make ${field} add up to ${tyres}, then ${thenPrice}${quickEntry}`;
  }
  if (cards > 1) {
    return `In Tyre, select ${select} and make ${field} add up to ${tyres}, then ${thenPrice}${quickEntry}`;
  }
  return repair
    ? `In Tyre, select Tyre repair and set Tyres to repair to ${tyres}, then ${thenPrice}${quickEntry}`
    : `In Tyre, select Replacement tyre and check the Quantity (the customer's quote has ${count}), then ${thenPrice}`;
}

/** Whether a time stamp is within the last gapMs. One dated after now (a clock moved back) is not. */
function within(at: string | undefined, now: Date, gapMs: number): boolean {
  if (!at) return false;
  const since = now.getTime() - Date.parse(at);
  return since >= 0 && since < gapMs;
}

/**
 * Whether an admin edit may change the quote's service.
 *
 * Refused: an edit that would change it away from the service the customer
 * chose on their link, while the quote still holds that choice, unless it says
 * it overrides the choice (from a version of Assisted Chat that shows the
 * choice and asks staff first). A released version knows nothing of the
 * choice, so its edits are refused however often they are sent: sending the
 * same edit again is not consent, because its refusal may never have been on
 * screen (Get Price shows it only inside the closed breakdown).
 *
 * So staff are also told on their iPhones: every phone at most once in ten
 * minutes for the same edit, and in between the admin who made it on their
 * own phone, at most once in thirty seconds.
 */
export function checkStaffServiceChange(input: {
  breakdown: unknown;
  current: string | null;
  requested: string | undefined;
  override: boolean;
  now: Date;
  customerName?: string | null;
  /** The admin who made the edit. */
  actor?: string | null;
  /** How many tyres the quote is for now. */
  tyres?: number | null;
  /** How many tyres the edited draft lists in Tyre, each with its own count; null when not known. */
  cards?: number | null;
}): StaffServiceCheck {
  const choice = readCustomerServiceChoice(input.breakdown);
  if (!choice || input.override) return { ok: true };
  if (input.requested === undefined || input.requested === input.current) return { ok: true };
  // Staff overrode the choice already: it no longer stands on the quote.
  if (input.current !== choice.service) return { ok: true };
  const chosen = STAFF_SERVICE_LABELS[choice.service];
  const requested = STAFF_SERVICE_LABELS[input.requested] ?? input.requested;
  // A service-only draft sends no tyres, though it keeps them, and Tyre shows
  // them again once a service is chosen there: how many is not known.
  const serviceOnly = input.requested === 'assess' || input.requested === 'locking_nut';
  const cards = serviceOnly || input.cards == null || !Number.isFinite(input.cards)
    ? null
    : Math.max(0, Math.trunc(input.cards));
  const steps = staffSteps(choice.service, Math.max(1, Math.trunc(input.tyres ?? 1) || 1), cards);
  const alert = {
    title: `Customer chose ${chosen}`,
    body: `${customerForStaff(input.customerName)} chose ${chosen} on their link, so the change to ${requested} was not saved. ${steps}`,
  };
  const at = input.now.toISOString();
  const actor = input.actor?.trim() || null;
  const broadcastDue = !(choice.warned?.service === input.requested
    && within(choice.warned.at, input.now, SERVICE_ALERT_GAP_MS));
  // The broadcast reaches the admin's phone too.
  const directDue = !broadcastDue && actor !== null
    && !(choice.told?.user === actor && within(choice.told.at, input.now, STAFF_ALERT_GAP_MS));
  return {
    ok: false,
    chosen: choice.service,
    message: `The customer chose ${chosen} on their link, so nothing was changed. ${steps} If the job really is different, start a new quote and send a new link.`,
    broadcast: broadcastDue ? alert : null,
    direct: directDue && actor ? { ...alert, user: actor } : null,
    record: broadcastDue
      ? { ...choice, warned: { service: input.requested, at }, ...(actor ? { told: { user: actor, at } } : {}) }
      : directDue && actor ? { ...choice, told: { user: actor, at } } : null,
  };
}

/**
 * The quote's service when a choice sent on a link already used would have
 * changed it, otherwise null. A second page left open on the choice can send
 * one after the first was saved: the job stays as it is, and the customer is
 * asked to call to change it.
 */
export function serviceKeptOverLateChoice(
  serviceType: string | null | undefined,
  chosen: CustomerService | null | undefined,
): CustomerService | null {
  const applied = appliedCustomerService(serviceType, chosen);
  const current = (serviceType ?? 'fit') as CustomerService;
  return applied && applied !== current ? current : null;
}

/** The staff alert for a choice that came after the location was shared, or after the booking was made. */
export function lateServiceChoicePush(
  customerName: string | null | undefined,
  chosen: CustomerService,
  kept: CustomerService,
  booked = false,
): { title: string; body: string } {
  const who = customerForStaff(customerName);
  return {
    title: `Customer asked for ${customerServicePhrase(chosen)}`,
    body: booked
      ? `${who} asked for ${customerServicePhrase(chosen)} on their link, but the booking is already made for ${customerServicePhrase(kept)}. Call them to check.`
      : `${who} asked for ${customerServicePhrase(chosen)} after sharing their location, but the quote is still for ${customerServicePhrase(kept)}. Call them to check.`,
  };
}
