import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ phone: vi.fn(), inbox: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: {}, bookings: {}, bookingTyres: {}, tyreProducts: {} }));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: state.inbox }));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPush: state.phone, sendAdminOpsPushInBackground: vi.fn() }));
vi.mock('@/lib/customer-booking-access', () => ({ buildCustomerBookingTrackingUrl: vi.fn() }));
vi.mock('@/lib/email/resend', () => ({ sendBookingEmailOnce: vi.fn() }));
vi.mock('@/lib/email/templates', () => ({ bookingConfirmed: vi.fn(), paymentReceipt: vi.fn(), adminNewBooking: vi.fn() }));
vi.mock('@/lib/tracking-session', () => ({ ensureTrackingSession: vi.fn() }));
vi.mock('@/lib/notifications/expo-admin-push', () => ({ sendAdminExpoPush: vi.fn() }));
vi.mock('@/lib/notifications/driver-push', () => ({ notifyDriverPaymentReceived: vi.fn() }));
vi.mock('@/lib/inventory/stock-service', () => ({ commitReservationsForBooking: vi.fn() }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerBookingStatus: vi.fn() }));
vi.mock('@/lib/voodoo-sms', () => ({ sendVoodooSms: vi.fn() }));

import { alertPaymentNeedsReview } from '@/lib/payments/payment-success-notifications';

beforeEach(() => {
  state.phone.mockReset().mockResolvedValue({ accepted: 1, failed: 0 });
  state.inbox.mockReset().mockResolvedValue(undefined);
});

// Production, 2026-12-15: this alert only reached the admin inbox, which nobody opens.
it('tells the staff iPhones when money is taken for a cancelled booking', async () => {
  await alertPaymentNeedsReview({ bookingId: 'b1', refNumber: 'TYR-2026-TEST', amountPence: 28431, reason: 'payment_received_for_cancelled_booking' });

  expect(state.phone).toHaveBeenCalledWith({
    kind: 'payment_needs_review',
    title: 'Payment needs a decision',
    body: '£284.31 was paid for TYR-2026-TEST, but the booking is cancelled or refunded. Refund it or reopen the booking.',
    data: { refNumber: 'TYR-2026-TEST' },
  });
  expect(state.inbox).toHaveBeenCalledWith(expect.objectContaining({ title: 'Payment needs a decision', severity: 'critical' }));
});

it('still writes the inbox entry when the phones cannot be reached', async () => {
  state.phone.mockResolvedValue({ accepted: 0, failed: 0, unavailable: true });
  await alertPaymentNeedsReview({ bookingId: 'b1', refNumber: 'TYR-2026-TEST', amountPence: 100, reason: 'deposit_already_settled' });
  expect(state.inbox).toHaveBeenCalledTimes(1);
});

it('sends nothing for a reason that needs no decision', async () => {
  await alertPaymentNeedsReview({ bookingId: 'b1', refNumber: 'TYR-2026-TEST', amountPence: 100, reason: 'duplicate' });
  expect(state.phone).not.toHaveBeenCalled();
  expect(state.inbox).not.toHaveBeenCalled();
});
