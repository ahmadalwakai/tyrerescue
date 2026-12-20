/** Existing website service location; separate from the company's legal address. */
export const WORKSHOP_ADDRESS = {
  streetAddress: '3, 10 Gateside St',
  addressLocality: 'Glasgow',
  postalCode: 'G31 1PD',
  addressRegion: 'Scotland',
  addressCountry: 'GB',
} as const;

export const WORKSHOP_ADDRESS_LABEL = `${WORKSHOP_ADDRESS.streetAddress}, ${WORKSHOP_ADDRESS.addressLocality} ${WORKSHOP_ADDRESS.postalCode}`;

/**
 * Public business line for calls and WhatsApp: the Vonage number answered by
 * the phone system in lib/phone (calls) and lib/phone/whatsapp.ts (WhatsApp).
 * The shared parts of the site, the receptionist and the email brand read it
 * from here; many pages, emails and invoices carry it as a literal, so a number
 * change also greps for '0131 287 7618', '01312877618' and '441312877618'.
 */
export const BUSINESS_PHONE_DISPLAY = '0131 287 7618' as const;
export const BUSINESS_PHONE_TEL = '01312877618' as const;
export const BUSINESS_PHONE_E164 = '+441312877618' as const;
/** The same line on WhatsApp, in the digits-only form wa.me links take. */
export const BUSINESS_WHATSAPP_DIGITS = '441312877618' as const;

/**
 * The old public number, a bOnline line. While it still forwards to the new
 * one, bOnline reports calls to it, and must never treat it as a customer.
 */
export const BONLINE_LEGACY_LINE_DISPLAY = '0333 015 2519' as const;
export const BONLINE_LEGACY_LINE_E164 = '+443330152519' as const;

/** The company behind Tyre Rescue, as registered at Companies House (checked 19 Dec 2026). */
export const LEGAL_ENTITY = {
  name: 'GORBALS TYRES LTD',
  companyNumber: 'SC784534',
  registeredOffice: 'Unit 3, 10 Gateside Street, Glasgow, G31 1PB',
} as const;
