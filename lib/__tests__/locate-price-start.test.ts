import { expect, it } from 'vitest';
import { readBooking, readPriceStart } from '@/app/locate/[token]/PriceStep';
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
