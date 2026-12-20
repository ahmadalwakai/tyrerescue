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
 * customer's choice without anyone noticing. Such an edit is refused once and
 * staff are told what the customer chose (checkStaffServiceChange).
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

/** Staff who were told of the customer's choice can make the same change again for this long. */
export const SERVICE_WARNING_REPEAT_MS = 10 * 60 * 1000;

export interface CustomerServiceChoice {
  service: CustomerService;
  at: string;
  /** The service staff were last told about: an admin edit asked for it and was refused. */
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
  | { ok: false; warned: { service: string; at: string }; message: string };

/**
 * Whether an admin edit may change the quote's service.
 *
 * Refused: the first edit that would change it away from the service the
 * customer chose on their link, while the quote still holds that choice. Staff
 * are told what the customer chose. The same change made again within ten
 * minutes goes through: staff were told and meant it. So does one that says
 * it overrides the customer's choice (a version of the app that shows it).
 */
export function checkStaffServiceChange(input: {
  breakdown: unknown;
  current: string | null;
  requested: string | undefined;
  override: boolean;
  now: Date;
}): StaffServiceCheck {
  const choice = readCustomerServiceChoice(input.breakdown);
  if (!choice || input.override) return { ok: true };
  if (input.requested === undefined || input.requested === input.current) return { ok: true };
  // Staff changed it already, after being told: the customer's choice no longer stands on the quote.
  if (input.current !== choice.service) return { ok: true };
  const warned = choice.warned;
  if (warned && warned.service === input.requested) {
    const age = input.now.getTime() - Date.parse(warned.at);
    if (age >= 0 && age <= SERVICE_WARNING_REPEAT_MS) return { ok: true };
  }
  const chosen = STAFF_SERVICE_LABELS[choice.service];
  const requested = STAFF_SERVICE_LABELS[input.requested] ?? input.requested;
  return {
    ok: false,
    warned: { service: input.requested, at: input.now.toISOString() },
    message: `The customer chose ${chosen} on their link. Select ${chosen} as the service and try again. `
      + `To change the job to ${requested} anyway, try again within 10 minutes.`,
  };
}
