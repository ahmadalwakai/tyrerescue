/**
 * Names the apps put in when staff did not take one ("Walk-in customer"), and
 * anything that is not a name (a phone number typed into the name box).
 */
const PLACEHOLDER_NAMES = new Set(['walk-in', 'walk-in customer', 'walkin', 'walk in', 'walk in customer', 'customer', 'unknown', 'guest', 'n/a', 'na']);

/** True when the booking holds no real customer name. */
export function isPlaceholderCustomerName(fullName: string | null | undefined): boolean {
  const name = (fullName ?? '').trim();
  // A phone number typed into the name box (5+ digits) is not a name; "A1 Taxis" is.
  return !name || PLACEHOLDER_NAMES.has(name.toLowerCase()) || name.replace(/[^0-9]/g, '').length >= 5;
}

/**
 * First name for the greeting, or "there" ("Hi there") when the quote has no
 * real name. "Hi Walk-in" reached customers before this.
 */
export function greetingName(fullName: string | null | undefined): string {
  if (isPlaceholderCustomerName(fullName)) return 'there';
  const first = (fullName ?? '').trim().split(/\s+/)[0];
  if (!first || PLACEHOLDER_NAMES.has(first.toLowerCase())) return 'there';
  return first;
}

/** The whole name for an email greeting ("Hi Sam Smith,"), or "there" when there is none. */
export function emailGreetingName(fullName: string | null | undefined): string {
  return isPlaceholderCustomerName(fullName) ? 'there' : (fullName ?? '').trim();
}
