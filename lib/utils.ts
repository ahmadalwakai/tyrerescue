/**
 * Utility functions for the application
 */

/** Unambiguous when read aloud or typed: no 0/O, 1/I/L. */
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const REF_RANDOM_LENGTH = 8;

/**
 * Generate a booking reference number.
 * Format: TYR-YYYY-XXXXXXXX (8 characters, about 40 bits, from a CSPRNG).
 *
 * The reference is shown to customers and must not be guessable, and the old
 * 5-digit form collided often enough to fail checkouts as volume grew.
 */
export function generateRefNumber(): string {
  const year = new Date().getFullYear();
  const bytes = new Uint8Array(REF_RANDOM_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let random = '';
  for (const byte of bytes) random += REF_ALPHABET[byte % REF_ALPHABET.length];
  return `TYR-${year}-${random}`;
}

/**
 * Whether text has the shape of a booking reference: the current 8-character
 * form above, or the 5-digit form older bookings still carry.
 */
export function isBookingRefFormat(value: string): boolean {
  return /^[A-Z]{2,4}-\d{4}-[A-Z0-9]{3,8}$/.test(value.trim().toUpperCase());
}

/**
 * Format a date for display
 */
export function formatDate(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
}

/**
 * Format a date and time for display
 */
export function formatDateTime(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

/**
 * Format a time for display
 */
export function formatTime(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

/**
 * Calculate minutes until a future time
 */
export function minutesUntil(futureDate: Date): number {
  const now = new Date();
  const diffMs = futureDate.getTime() - now.getTime();
  return Math.max(0, Math.round(diffMs / 60000));
}

/**
 * Check if a date is today
 */
export function isToday(date: Date): boolean {
  const today = new Date();
  return (
    date.getDate() === today.getDate() &&
    date.getMonth() === today.getMonth() &&
    date.getFullYear() === today.getFullYear()
  );
}

/**
 * Check if a date is in the past
 */
export function isPast(date: Date): boolean {
  return date.getTime() < Date.now();
}

/**
 * Format tyre size for display
 */
export function formatTyreSize(width: number, aspect: number, rim: number): string {
  return `${width}/${aspect}/R${rim}`;
}

/**
 * Validate UK phone number
 */
export const UK_PHONE_REGEX = /^(\+44|0)[1-9]\d{8,10}$/;
export function isValidUKPhone(phone: string): boolean {
  const cleanedPhone = phone.replace(/\s/g, '');
  return UK_PHONE_REGEX.test(cleanedPhone);
}

/**
 * Validate email address
 */
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isValidEmail(email: string): boolean {
  return EMAIL_REGEX.test(email);
}

/**
 * Validate UK postcode
 */
export const POSTCODE_REGEX = /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i;
export function isValidPostcode(postcode: string): boolean {
  return POSTCODE_REGEX.test(postcode.trim());
}

/** Simple phone formatting for display (no mutation) */
export const PHONE_DISPLAY_REGEX = /^[\d\s+()-]{10,}$/;

/**
 * Validate UK postcode
 */
export function isValidUKPostcode(postcode: string): boolean {
  const postcodeRegex = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
  return postcodeRegex.test(postcode);
}

/**
 * Slugify a string for URLs
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/--+/g, '-')
    .trim();
}

/**
 * Truncate text to a maximum length
 */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 3) + '...';
}
