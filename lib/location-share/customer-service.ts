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
 * The choice is also kept on the quote's price breakdown. Assisted Chat does
 * not know of it: its draft keeps the service it had when the link was sent
 * and sends that with every price, quote and dispatch, which would undo the
 * customer's choice without anyone noticing. Such an edit is refused, and
 * staff are told what the customer chose, unless it says staff meant it
 * (checkStaffServiceChange).
 */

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

/** A refused edit rings the staff iPhones at most once in this time, for the same quote and service. */
export const SERVICE_ALERT_GAP_MS = 10 * 60 * 1000;

export interface CustomerServiceChoice {
  service: CustomerService;
  at: string;
  /** The last refused edit the staff iPhones were alerted to: the service it asked for, and when. */
  warned?: { service: string; at: string };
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
  return {
    service,
    at,
    ...(warned && typeof warned.service === 'string' && typeof warned.at === 'string'
      ? { warned: { service: warned.service, at: warned.at } }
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
      /** The staff iPhone alert, or null when this same edit was alerted a moment ago. */
      alert: { title: string; body: string } | null;
      /** Kept on the quote when the alert is sent. */
      warned: { service: string; at: string };
    };

/**
 * Whether an admin edit may change the quote's service.
 *
 * Refused: an edit that would change it away from the service the customer
 * chose on their link, while the quote still holds that choice, unless it says
 * it overrides the choice (from a version of Assisted Chat that shows the
 * choice and asks staff first). A released version knows nothing of the
 * choice, so its edits are refused however often they are sent: sending the
 * same edit again is not consent, because its refusal may never have been on
 * screen (Get Price shows it only inside the closed breakdown). So staff are
 * also told on their iPhones, at most once in ten minutes for the same edit.
 */
export function checkStaffServiceChange(input: {
  breakdown: unknown;
  current: string | null;
  requested: string | undefined;
  override: boolean;
  now: Date;
  customerName?: string | null;
}): StaffServiceCheck {
  const choice = readCustomerServiceChoice(input.breakdown);
  if (!choice || input.override) return { ok: true };
  if (input.requested === undefined || input.requested === input.current) return { ok: true };
  // Staff overrode the choice already: it no longer stands on the quote.
  if (input.current !== choice.service) return { ok: true };
  const chosen = STAFF_SERVICE_LABELS[choice.service];
  const requested = STAFF_SERVICE_LABELS[input.requested] ?? input.requested;
  const warned = choice.warned;
  const sinceAlert = warned && warned.service === input.requested
    ? input.now.getTime() - Date.parse(warned.at)
    : Number.NaN;
  // A warning dated after now (a clock moved back) does not count.
  const alertedJustNow = sinceAlert >= 0 && sinceAlert < SERVICE_ALERT_GAP_MS;
  const steps = `Select ${chosen} in Tyre, then Get Price. If the job really is different, start a new quote and send a new link.`;
  const who = input.customerName?.trim() || 'The customer';
  return {
    ok: false,
    chosen: choice.service,
    message: `The customer chose ${chosen} on their link, so nothing was changed. ${steps}`,
    alert: alertedJustNow ? null : {
      title: `Customer chose ${chosen}`,
      body: `${who} chose ${chosen} on their link, so the change to ${requested} was not saved. ${steps}`,
    },
    warned: { service: input.requested, at: input.now.toISOString() },
  };
}
