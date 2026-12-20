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
