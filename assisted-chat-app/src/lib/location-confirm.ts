import type { AssistedChatDraft } from '../types/assisted-chat';

/**
 * The draft patch for a confirmed fitting location. Shared by the address
 * search in LocationSection and by Quick entry, so both produce exactly the
 * same location and clear the same pricing and payment state.
 *
 * No validation happens here; callers check the coordinates first.
 */
export function buildConfirmedLocationPatch(
  draft: AssistedChatDraft,
  address: string,
  center: [number, number],
  postcode: string | null,
): Partial<AssistedChatDraft> {
  const [lng, lat] = center;
  return {
    location: {
      ...draft.location,
      method: 'address',
      address,
      lat,
      lng,
      postcode,
      link: null,
      whatsappLink: null,
      status: 'received',
    },
    quote: null,
    priceNeedsRefresh: Boolean(draft.quote || draft.priceNeedsRefresh),
    paymentChoice: null,
    paymentLink: null,
    dispatchedRefNumber: null,
    dispatchedBookingId: null,
  };
}
