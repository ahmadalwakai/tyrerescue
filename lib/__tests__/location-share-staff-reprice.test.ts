import { describe, expect, it } from 'vitest';
import { keepCustomerLinkThroughReprice, linkPricePence } from '@/lib/location-share/staff-reprice';

const NOW = new Date('2026-12-20T10:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000).toISOString();
const tyreLines = [{ productId: 'tyre-a', unitPrice: 50, requestedSize: '205/55R16', sizeDisplay: '205/55/R16', quantity: 2, brand: 'Budget A', service: 'fit' }];
const liveQuote = { totalPence: 12_000, quotedAt: minutes(-5), expiresAt: minutes(10), etaMinutes: 20 };
const proposal = (extra: Record<string, unknown> = {}) => ({ totalPence: 12_000, proposedAt: minutes(-2), etaMinutes: 20, remindedAt: null, discount: null, ...extra });
const link = {
  customerPageSeenAt: minutes(-1),
  customerPriceConfirmed: { at: minutes(-5), by: 'staff', workedOutPence: 12_000, totalPence: 12_000 },
  customerPriceDeclined: { at: minutes(-4) },
  customerDiscount: { budgetPence: 9_000, fromPence: 12_000, askedAt: minutes(-3), answeredAt: minutes(-1), outcome: 'price', toPence: 12_000 },
};
const fresh = (extra: Record<string, unknown> = {}) => ({ total: 120, subtotal: 100, tyreLines, ...extra });

describe('the price the link stands on', () => {
  it('is the price on screen, else the one waiting for staff, else the quote total', () => {
    expect(linkPricePence({ customerQuote: liveQuote, customerPriceProposal: proposal({ totalPence: 9_000 }), total: 50 }, NOW)).toBe(12_000);
    expect(linkPricePence({ customerQuote: { ...liveQuote, expiresAt: minutes(-1) }, customerPriceProposal: proposal({ totalPence: 9_000 }) }, NOW)).toBe(9_000);
    expect(linkPricePence({ customerPriceProposal: proposal({ proposedAt: minutes(-61) }), total: 99.5 }, NOW)).toBe(9_950);
    expect(linkPricePence({}, NOW)).toBeNull();
    expect(linkPricePence(null, NOW)).toBeNull();
  });
});

describe('the location link through an admin reprice', () => {
  it('keeps everything when the price came out the same for the same tyres (copying the link, "Get price")', () => {
    const before = { ...fresh(), customerQuote: liveQuote, customerPriceProposal: proposal(), ...link };
    expect(keepCustomerLinkThroughReprice(fresh({ subtotal: 101 }), before, 12_000, NOW)).toEqual({
      ...fresh({ subtotal: 101 }), customerQuote: liveQuote, customerPriceProposal: proposal(), ...link,
    });
    // A price still waiting for staff stays waiting.
    const waiting = { ...fresh(), customerPriceProposal: proposal() };
    expect(keepCustomerLinkThroughReprice(fresh(), waiting, 12_000, NOW)).toMatchObject({ customerPriceProposal: proposal() });
  });

  it('starts the link again, keeping only when the page was open, when the price changed', () => {
    const before = { ...fresh(), customerQuote: liveQuote, customerPriceProposal: proposal(), ...link };
    expect(keepCustomerLinkThroughReprice(fresh({ total: 125 }), before, 12_500, NOW)).toEqual({
      ...fresh({ total: 125 }), customerPageSeenAt: link.customerPageSeenAt,
    });
  });

  it('treats a lower price as a change too', () => {
    const before = { ...fresh(), customerQuote: liveQuote, customerPriceConfirmed: link.customerPriceConfirmed };
    const next = keepCustomerLinkThroughReprice(fresh({ total: 110 }), before, 11_000, NOW);
    expect(next.customerQuote).toBeUndefined();
    expect(next.customerPriceConfirmed).toBeUndefined();
  });

  it('treats other tyres at the same price as a change', () => {
    const before = { ...fresh(), customerQuote: liveQuote };
    const otherBrand = fresh({ tyreLines: [{ ...tyreLines[0], productId: 'tyre-b', brand: 'Budget B' }] });
    expect(keepCustomerLinkThroughReprice(otherBrand, before, 12_000, NOW).customerQuote).toBeUndefined();
    const otherCount = fresh({ tyreLines: [{ ...tyreLines[0], quantity: 1 }] });
    expect(keepCustomerLinkThroughReprice(otherCount, before, 12_000, NOW).customerQuote).toBeUndefined();
  });

  it('treats an unknown new price, or no price before, as a change', () => {
    const before = { ...fresh(), customerQuote: liveQuote, customerPageSeenAt: link.customerPageSeenAt };
    expect(keepCustomerLinkThroughReprice(fresh(), before, null, NOW)).toEqual({ ...fresh(), customerPageSeenAt: link.customerPageSeenAt });
    expect(keepCustomerLinkThroughReprice(fresh(), { customerPriceDeclined: link.customerPriceDeclined }, 12_000, NOW)).toEqual(fresh());
    expect(keepCustomerLinkThroughReprice(fresh(), null, 12_000, NOW)).toEqual(fresh());
  });

  it('keeps "we will call" through an edit that changed nothing, and lets a real change ask again', () => {
    const before = { ...fresh(), customerPriceDeclined: link.customerPriceDeclined };
    expect(keepCustomerLinkThroughReprice(fresh(), before, 12_000, NOW)).toMatchObject({ customerPriceDeclined: link.customerPriceDeclined });
    expect(keepCustomerLinkThroughReprice(fresh({ total: 130 }), before, 13_000, NOW).customerPriceDeclined).toBeUndefined();
  });
});
