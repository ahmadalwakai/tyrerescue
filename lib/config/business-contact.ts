/** Existing website service location; separate from the company's legal address. */
export const WORKSHOP_ADDRESS = {
  streetAddress: '3, 10 Gateside St',
  addressLocality: 'Glasgow',
  postalCode: 'G31 1PD',
  addressRegion: 'Scotland',
  addressCountry: 'GB',
} as const;

export const WORKSHOP_ADDRESS_LABEL = `${WORKSHOP_ADDRESS.streetAddress}, ${WORKSHOP_ADDRESS.addressLocality} ${WORKSHOP_ADDRESS.postalCode}`;

/** Public business line; bOnline must never treat it as a customer caller. */
export const BUSINESS_PHONE_DISPLAY = '0333 015 2519' as const;
export const BUSINESS_PHONE_TEL = '03330152519' as const;
export const BUSINESS_PHONE_E164 = '+443330152519' as const;

/** The company behind Tyre Rescue, as registered at Companies House (checked 19 Dec 2026). */
export const LEGAL_ENTITY = {
  name: 'GORBALS TYRES LTD',
  companyNumber: 'SC784534',
  registeredOffice: 'Unit 3, 10 Gateside Street, Glasgow, G31 1PB',
} as const;
