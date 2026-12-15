import { expect, it } from 'vitest';
import { parseBudget, readBooking, readDiscountAnswer, readPriceStart } from '@/app/locate/[token]/PriceStep';
import { customerInvoiceHref, customerTrackingHref, whatsAppHrefFor } from '@/components/booking/CustomerBookingExtras';

it('reads the booking\'s reference and access token, or nothing', () => {
  expect(readBooking({ refNumber: 'TR-1', accessToken: 'tok' })).toEqual({ refNumber: 'TR-1', accessToken: 'tok', invoiceAvailable: false });
  // Only the server's yes shows the invoice.
  expect(readBooking({ refNumber: 'TR-1', accessToken: 'tok', invoiceAvailable: true })?.invoiceAvailable).toBe(true);
  expect(readBooking({ refNumber: 'TR-1', accessToken: 'tok', invoiceAvailable: 'yes' })?.invoiceAvailable).toBe(false);
  expect(readBooking({ refNumber: 'TR-1' })).toBeNull();
  expect(readBooking({ refNumber: ' ', accessToken: 'tok' })).toBeNull();
  expect(readBooking(null)).toBeNull();
});

it('carries the booking into the booked states', () => {
  const booking = { refNumber: 'TR-1', accessToken: 'tok', invoiceAvailable: true };
  expect(readPriceStart({ state: 'paid', booking })).toEqual({ state: 'paid', booking });
  expect(readPriceStart({ state: 'booked' })).toEqual({ state: 'booked', booking: null });
  expect(readPriceStart({ state: 'pay_on_site', booking })).toEqual({ state: 'pay_on_site', booking });
});

it('builds links that carry the booking\'s own access token', () => {
  const booking = { refNumber: 'TR-1', accessToken: 'a.b+c' };
  expect(customerInvoiceHref(booking)).toBe('/api/customer-booking/TR-1/invoice?accessToken=a.b%2Bc');
  expect(customerTrackingHref(booking)).toBe('/tracking/TR-1?accessToken=a.b%2Bc');
});

it('types the booking number into the WhatsApp message', () => {
  const href = whatsAppHrefFor('TR-77', '447000000000');
  expect(href.startsWith('https://wa.me/447000000000?text=')).toBe(true);
  expect(decodeURIComponent(href.split('text=')[1])).toContain('TR-77');
});

it('reads a price staff are still confirming, and whether the page should say we will call', () => {
  expect(readPriceStart({ state: 'confirming', overdue: false })).toEqual({ state: 'confirming', overdue: false });
  expect(readPriceStart({ state: 'confirming', overdue: true })).toEqual({ state: 'confirming', overdue: true });
  expect(readPriceStart({ state: 'confirming', overdue: 'yes' })).toEqual({ state: 'confirming', overdue: false });
});

const price = {
  totalPence: 12_840, total: 128.4, subtotal: 107, vatAmount: 21.4, lines: [], tyres: [],
  bookingType: 'emergency', scheduledAt: null, etaMinutes: 19, expiresAt: null,
};

it('reads whether to ask "are you happy", and how a discount request ended', () => {
  expect(readPriceStart({ state: 'offer', price, canAskDiscount: true }))
    .toMatchObject({ state: 'offer', price: { totalPence: 12_840 }, canAskDiscount: true, discount: null });
  // Only the server's yes asks the question.
  expect(readPriceStart({ state: 'offer', price, canAskDiscount: 'yes' })).toMatchObject({ canAskDiscount: false });
  expect(readPriceStart({ state: 'offer', price: null })).toEqual({ state: 'offer', price: null, canAskDiscount: false, discount: null });
  expect(readDiscountAnswer({ fromPence: 12_840, toPence: 11_200, outcome: 'price' }))
    .toEqual({ fromPence: 12_840, toPence: 11_200, outcome: 'price' });
  expect(readDiscountAnswer({ fromPence: 12_840, toPence: 11_200, outcome: 'call' }))
    .toEqual({ fromPence: 12_840, toPence: null, outcome: 'call' });
  expect(readDiscountAnswer({ fromPence: 12_840, outcome: 'price' })).toBeNull();
  expect(readDiscountAnswer({ fromPence: 12_840, outcome: 'maybe' })).toBeNull();
});

it('reads a discount being checked, with the price still payable or not', () => {
  expect(readPriceStart({ state: 'discount', price, budgetPence: 9_000, overdue: false }))
    .toMatchObject({ state: 'discount', price: { totalPence: 12_840 }, budgetPence: 9_000, overdue: false });
  expect(readPriceStart({ state: 'discount', price: null, budgetPence: 9_000, overdue: true }))
    .toEqual({ state: 'discount', price: null, budgetPence: 9_000, overdue: true });
  expect(readPriceStart({ state: 'discount', price, budgetPence: 0 })).toBeNull();
});

it('reads a budget as people type it, in whole pence, from £1', () => {
  expect(parseBudget('90')).toBe(9_000);
  expect(parseBudget(' £90.50 ')).toBe(9_050);
  expect(parseBudget('1,200')).toBe(120_000);
  // Phones set to a comma decimal mark.
  expect(parseBudget('45,50')).toBe(4_550);
  expect(parseBudget('45,5')).toBe(4_550);
  expect(parseBudget('1.234,50')).toBe(123_450);
  expect(parseBudget('1,234.50')).toBe(123_450);
  expect(parseBudget('0.50')).toBeNull();
  expect(parseBudget('90.505')).toBeNull();
  expect(parseBudget('ninety')).toBeNull();
  expect(parseBudget('')).toBeNull();
});
