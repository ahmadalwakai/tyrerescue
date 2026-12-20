// The brand a customer message speaks as: the email header and footer, the
// sender name, the SMS wording and the site the tracking link opens on.
//
// Every booking source gets the Tyre Rescue brand, exactly as before, unless it
// has an entry here. Kerbside Tyres is the first: its customers book and pay on
// kerbsidetyres.uk, so a Tyre Rescue email with a tyrerescue.uk link reads as a
// mistake. Admin and driver messages are not affected.
import { getOutboundUrl } from './site';
import { BUSINESS_PHONE_DISPLAY } from './business-contact';
import { normalizeProjectSourceApp } from '@/lib/integrations/project-sources';

export interface MessageBrand {
  name: string;
  /**
   * Origin of the footer links and of the tracking link, with no trailing slash.
   * Null: the brand has no site of its own for messages, so links go where they
   * went before brands existed (the booking source's site).
   */
  siteUrl: string | null;
  header: {
    /** Image shown above the content. */
    logoUrl: string;
    logoWidth: number;
    logoHeight: number;
    /** Written next to the image for a brand whose image is an icon, not a wordmark. */
    wordmark: string | null;
    tagline: string;
    background: string;
    accent: string;
  };
  address: string;
  phoneDisplay: string;
  footerPhoneLine: string;
  footerHoursLine: string;
  /** Null: the brand has no support mailbox, so messages give the phone number only. */
  supportEmail: string | null;
  privacyPath: string;
  termsPath: string;
  /** Who operates the brand, when it is a trading name. Shown in the footer. */
  legalLine: string | null;
}

/** How a message is sent. Unset fields fall back to the provider's defaults. */
export interface MessageSender {
  name: string;
  address?: string;
  /** Used by the Resend backup when ZeptoMail cannot send. Unset: no backup. */
  backup?: { address: string; replyTo?: string };
}

/** A rendered customer email with the sender it should go out as. */
export interface BrandedEmail {
  subject: string;
  html: string;
  sender: MessageSender;
}

export const TYRE_RESCUE_MESSAGE_BRAND: MessageBrand = {
  name: 'Tyre Rescue',
  siteUrl: null,
  header: {
    logoUrl: 'https://www.tyrerescue.uk/logo.svg',
    logoWidth: 160,
    logoHeight: 48,
    wordmark: null,
    tagline: 'Emergency Mobile Tyre Fitting',
    background: '#09090B',
    accent: '#F97316',
  },
  address: '3, 10 Gateside St, Glasgow G31 1PD',
  phoneDisplay: BUSINESS_PHONE_DISPLAY,
  footerPhoneLine: `Phone and WhatsApp: ${BUSINESS_PHONE_DISPLAY} (24/7)`,
  footerHoursLine: 'Workshop: 8am to Midnight, Every Day',
  supportEmail: 'support@tyrerescue.uk',
  privacyPath: '/privacy-policy',
  termsPath: '/terms-of-service',
  legalLine: null,
};

export const KERBSIDE_MESSAGE_BRAND: MessageBrand = {
  name: 'Kerbside Tyres',
  siteUrl: 'https://kerbsidetyres.uk',
  header: {
    logoUrl: 'https://kerbsidetyres.uk/brand/logo-512.png',
    logoWidth: 44,
    logoHeight: 44,
    wordmark: 'Kerbside Tyres',
    tagline: 'Tyres fitted at your home, your work or our Glasgow garage',
    background: '#0B0D10',
    accent: '#FF7A1A',
  },
  address: '3, 10 Gateside St, Glasgow G31 1PD',
  phoneDisplay: '0333 015 2519',
  footerPhoneLine: 'Phone: 0333 015 2519',
  footerHoursLine: 'Garage: 8am to midnight, every day',
  supportEmail: null,
  privacyPath: '/privacy',
  termsPath: '/terms',
  legalLine: 'Kerbside Tyres is a trading name operated by Tyre Rescue.',
};

const BRANDS_BY_SOURCE: Record<string, MessageBrand> = {
  kerbside_tyres: KERBSIDE_MESSAGE_BRAND,
};

export function getMessageBrand(sourceApp?: string | null): MessageBrand {
  const key = normalizeProjectSourceApp(sourceApp);
  return (key && BRANDS_BY_SOURCE[key]) || TYRE_RESCUE_MESSAGE_BRAND;
}

const envValue = (name: string): string | undefined => process.env[name]?.trim() || undefined;

// notify.kerbsidetyres.uk is verified in Resend. It receives no mail, so replies
// go to the Kerbside mailbox.
const KERBSIDE_BACKUP_SENDER = {
  address: 'bookings@notify.kerbsidetyres.uk',
  replyTo: 'support@kerbsidetyres.uk',
};

/**
 * The sender of a customer email. A brand's own address is used only when it is
 * configured, because the mail provider rejects a domain it has not verified.
 */
export function getMessageSender(sourceApp?: string | null): MessageSender {
  const brand = getMessageBrand(sourceApp);
  if (brand === KERBSIDE_MESSAGE_BRAND) {
    return { name: brand.name, address: envValue('KERBSIDE_FROM_EMAIL'), backup: KERBSIDE_BACKUP_SENDER };
  }
  return { name: brand.name };
}

/** The SMS sender name for a brand, or undefined to send as the default sender. */
export function getSmsSenderId(sourceApp?: string | null): string | undefined {
  return getMessageBrand(sourceApp) === KERBSIDE_MESSAGE_BRAND ? envValue('VOODOO_SMS_SENDER_ID_KERBSIDE') : undefined;
}

/**
 * The site a customer's tracking link opens on. A brand with its own tracking
 * page gets its own site; everyone else keeps the origin they had before.
 */
export function getCustomerTrackingOrigin(sourceApp?: string | null): string {
  return getMessageBrand(sourceApp).siteUrl ?? getOutboundUrl(sourceApp);
}
