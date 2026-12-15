/**
 * Quick Book Location Sharing Message Templates
 * 
 * Beautiful, professional templates for sharing location links with customers
 * via WhatsApp, SMS, Email, or copy-to-clipboard.
 */

import { normalizeCustomerPhoneInput } from './contact-normalization';

export interface LocationMessageContext {
  customerName: string;
  locationLink: string;
  serviceType?: 'fit' | 'repair' | 'assess' | 'locking_nut';
  expiryHours?: number;
}

const SERVICE_LABELS: Record<string, string> = {
  fit: 'mobile tyre fitting',
  repair: 'tyre repair',
  assess: 'vehicle assessment',
  locking_nut: 'locking wheel nut removal',
};

/**
 * Names the apps put in when staff did not take one ("Walk-in customer"), and
 * anything that is not a name (a phone number typed into the name box).
 */
const PLACEHOLDER_NAMES = new Set(['walk-in', 'walk-in customer', 'walkin', 'walk in', 'walk in customer', 'customer', 'unknown', 'guest', 'n/a', 'na']);

/**
 * First name for the greeting, or "there" ("Hi there") when the quote has no
 * real name. "Hi Walk-in" reached customers before this.
 */
export function greetingName(fullName: string | null | undefined): string {
  const name = (fullName ?? '').trim();
  if (!name || PLACEHOLDER_NAMES.has(name.toLowerCase()) || /\d/.test(name)) return 'there';
  const first = name.split(/\s+/)[0];
  if (!first || PLACEHOLDER_NAMES.has(first.toLowerCase())) return 'there';
  return first;
}

/**
 * Format service type for display
 */
function formatServiceType(serviceType?: string): string {
  if (!serviceType) return 'mobile tyre service';
  return SERVICE_LABELS[serviceType] || 'mobile tyre service';
}

/** The size step is only asked when the job fits a new tyre. */
/** Same services as customerJobNeedsTyreSize() in lib/location-share/customer-tyre-size.ts. */
function asksTyreSize(serviceType?: string): boolean {
  return !serviceType || serviceType === 'fit' || serviceType === 'repair';
}

/**
 * WhatsApp message template - concise and mobile-friendly. The link is the
 * whole booking now: location, tyre size, price and payment on one page.
 */
export function buildLocationWhatsAppMessage(ctx: LocationMessageContext): string {
  const firstName = greetingName(ctx.customerName);
  const service = formatServiceType(ctx.serviceType);
  const expiry = ctx.expiryHours ?? 2;
  const steps = [
    '📍 Share your location',
    ...(asksTyreSize(ctx.serviceType) ? ['🛞 Send your tyre size'] : []),
    '💷 See your price and pay securely',
  ].join('\n');

  return `Hi ${firstName} 👋

This is Tyre Rescue. You can book your ${service} in about a minute on this link:

${steps}

👉 ${ctx.locationLink}

The link is valid for ${expiry} hours. Reply to this message if you have any questions.

Thanks,
Tyre Rescue 🛞`;
}

/**
 * SMS message template - shorter for SMS character limits (plain characters
 * only, so the text stays in one SMS encoding).
 */
export function buildLocationSmsMessage(ctx: LocationMessageContext): string {
  const firstName = greetingName(ctx.customerName);
  const expiry = ctx.expiryHours ?? 2;
  const what = asksTyreSize(ctx.serviceType)
    ? 'share your location, send your tyre size and see your price'
    : 'share your location and see your price';

  return `Hi ${firstName}, Tyre Rescue here. Tap this link to ${what}. You can book and pay in a minute: ${ctx.locationLink} (valid ${expiry}hrs)`;
}

/**
 * Email subject line
 */
export function buildLocationEmailSubject(ctx: LocationMessageContext): string {
  void ctx;
  return 'Tyre Rescue - Book your tyre fitting in a minute';
}

/**
 * Email body template - professional and detailed
 */
export function buildLocationEmailBody(ctx: LocationMessageContext): string {
  const firstName = greetingName(ctx.customerName);
  const service = formatServiceType(ctx.serviceType);
  const expiry = ctx.expiryHours ?? 2;
  const steps = [
    'Share your location (your phone finds it for you)',
    ...(asksTyreSize(ctx.serviceType) ? ['Send your tyre size (we show you where to find it)'] : []),
    'See your price',
    'Pay securely to confirm your booking',
  ].map((step, index) => `${index + 1}. ${step}`).join('\n');

  return `Hi ${firstName},

Thank you for choosing Tyre Rescue for your ${service}.

You can book in about a minute on this link:

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📍 BOOK YOUR ${service.toUpperCase()}
${ctx.locationLink}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

How it works:
${steps}

This link expires in ${expiry} hours.

If you're having trouble, simply reply to this email and we'll help you out.

Thanks,
The Tyre Rescue Team

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📞 0333 015 2519
🌐 www.tyrerescue.uk
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
}

/**
 * Plain text template for clipboard (used when copying to paste elsewhere)
 */
export function buildLocationCopyMessage(ctx: LocationMessageContext): string {
  const firstName = greetingName(ctx.customerName);
  const service = formatServiceType(ctx.serviceType);
  const expiry = ctx.expiryHours ?? 2;
  const what = asksTyreSize(ctx.serviceType)
    ? 'share your location, send your tyre size and see your price'
    : 'share your location and see your price';

  return `Hi ${firstName},

Tyre Rescue here! You can book your ${service} in about a minute. Tap this link to ${what}, then pay securely on the same page:

${ctx.locationLink}

This link expires in ${expiry} hours.

Thanks,
Tyre Rescue
0333 015 2519`;
}

/**
 * Build WhatsApp URL with pre-filled message
 */
export function buildWhatsAppUrl(phone: string, message: string): string {
  let cleanPhone = normalizeCustomerPhoneInput(phone);
  if (cleanPhone.startsWith('+')) {
    cleanPhone = cleanPhone.slice(1);
  }
  if (cleanPhone.startsWith('00')) {
    cleanPhone = cleanPhone.slice(2);
  }
  if (cleanPhone.startsWith('0')) {
    cleanPhone = '44' + cleanPhone.slice(1);
  }

  return `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`;
}

/**
 * Build SMS URL (for mobile browsers)
 */
export function buildSmsUrl(phone: string, message: string): string {
  return `sms:${phone}?body=${encodeURIComponent(message)}`;
}

/**
 * Build mailto URL with subject and body
 */
export function buildEmailUrl(email: string, subject: string, body: string): string {
  return `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/**
 * Get all message templates for a given context
 */
export function getAllLocationMessages(ctx: LocationMessageContext) {
  return {
    whatsapp: buildLocationWhatsAppMessage(ctx),
    sms: buildLocationSmsMessage(ctx),
    emailSubject: buildLocationEmailSubject(ctx),
    emailBody: buildLocationEmailBody(ctx),
    copy: buildLocationCopyMessage(ctx),
  };
}

// ─── Booking Lifecycle SMS Templates ────────────────────

export interface BookingConfirmationSmsContext {
  customerName: string;
  refNumber: string;
  trackingUrl: string;
  /** The brand the customer booked with. Omitted: Tyre Rescue. */
  brandName?: string;
}

export function buildBookingConfirmationSmsMessage(ctx: BookingConfirmationSmsContext): string {
  const firstName = greetingName(ctx.customerName);
  return `${ctx.brandName ?? 'Tyre Rescue'} - Ref ${ctx.refNumber}. Hi ${firstName}, your booking is confirmed! Track your technician here: ${ctx.trackingUrl}`;
}

export interface TrackingSmsContext {
  customerName: string;
  refNumber: string;
  trackingUrl: string;
  /** The brand the customer booked with. Omitted: Tyre Rescue. */
  brandName?: string;
}

export function buildTrackingSmsMessage(ctx: TrackingSmsContext): string {
  const firstName = greetingName(ctx.customerName);
  return `Hi ${firstName}, your ${ctx.brandName ?? 'Tyre Rescue'} technician is on the way! Track live: ${ctx.trackingUrl} (Ref ${ctx.refNumber})`;
}
