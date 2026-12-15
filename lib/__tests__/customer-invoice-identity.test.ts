import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  booking: {} as Record<string, unknown>,
  built: [] as Array<{ customerName: string; customerEmail: string; customerPhone: string | null }>,
}));

// The first select of each response reads the booking; the second its tyres.
vi.mock('@/lib/db', () => {
  let call = 0;
  const chain = (rows: unknown[]) => {
    const c: Record<string, unknown> = {};
    for (const key of ['from', 'leftJoin']) c[key] = () => c;
    c.where = () => Object.assign(Promise.resolve(rows), { limit: async () => rows });
    return c;
  };
  return { db: { select: () => chain(call++ % 2 === 0 ? [state.booking] : []) } };
});
vi.mock('@/lib/payments/payment-summary', () => ({ getBookingPaymentSummary: async () => ({}) }));
vi.mock('@/lib/bookings/tyre-line-display', () => ({ displayStringsForBookingTyres: () => [] }));
vi.mock('@/lib/invoice-pdf', () => ({ generateBookingCustomerInvoicePdf: async () => new Uint8Array([37, 80, 68, 70]) }));
vi.mock('@/lib/invoices/invoice-domain', () => ({
  InvoiceDomainError: class InvoiceDomainError extends Error { status = 409; },
  buildBookingCustomerInvoiceFromBooking: (input: { booking: { customerName: string; customerEmail: string; customerPhone: string | null } }) => {
    state.built.push(input.booking);
    return {};
  },
}));

import { bookingCustomerInvoiceResponse } from '@/lib/invoices/booking-customer-invoice-response';

beforeEach(() => {
  state.built = [];
  state.booking = {
    id: 'b1', refNumber: 'TR-1', customerName: 'Sam Driver', customerEmail: 'sam.driver@outlook.com', customerPhone: '07700900123',
    subtotal: '79', vatAmount: '15.8', totalAmount: '94.8', createdAt: new Date('2026-12-14T16:00:00Z'), status: 'paid',
  };
});

it('keeps a real customer\'s details, and the phone unless asked to leave it off', async () => {
  expect((await bookingCustomerInvoiceResponse(undefined, 'dashboard')).status).toBe(200);
  expect(state.built[0]).toMatchObject({ customerName: 'Sam Driver', customerEmail: 'sam.driver@outlook.com', customerPhone: '07700900123' });
  await bookingCustomerInvoiceResponse(undefined, 'customer-link', { showPhone: false });
  expect(state.built[1]).toMatchObject({ customerName: 'Sam Driver', customerPhone: null });
});

it('never prints a phone or walk-in booking\'s placeholder name and email as the customer\'s', async () => {
  state.booking = { ...state.booking, customerName: 'Walk-in customer', customerEmail: 'phone-booking@tyrerescue.uk' };
  await bookingCustomerInvoiceResponse(undefined, 'customer-link', { showPhone: false });
  expect(state.built[0]).toMatchObject({ customerName: 'Customer', customerEmail: 'Not provided', customerPhone: null });
});
