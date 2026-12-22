/**
 * localStorage key of an unfinished booking on tyrerescue.uk.
 *
 * It has a module of its own, with no imports, because components that load on
 * every page read it (the booking reminder, the WhatsApp help sheet). Importing
 * it from BookingWizard.tsx makes every page download the whole wizard and its
 * map library. The wizard saves under the brand's bookingDraftKey in
 * lib/config/site.ts, which must stay equal to this.
 */
export const BOOKING_DRAFT_KEY = 'tyrerescue_booking_draft';
