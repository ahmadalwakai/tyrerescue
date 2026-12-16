import { describe, expect, it } from 'vitest';
import { adminNewBooking } from '../email/templates/admin-new-booking';
import { adminStaleAssignment } from '../email/templates/admin-stale-assignment';
import { adminUrgentNoDriver } from '../email/templates/admin-urgent-no-driver';
import { baseEmailTemplate } from '../email/templates/base';
import { bookingCancelled } from '../email/templates/booking-cancelled';
import { bookingConfirmed } from '../email/templates/booking-confirmed';
import { driverAssigned } from '../email/templates/driver-assigned';
import { driverWelcome } from '../email/templates/driver-welcome';
import { invoiceEmail } from '../email/templates/invoice';
import { jobAssigned } from '../email/templates/job-assigned';
import { jobCancelled } from '../email/templates/job-cancelled';
import { jobComplete } from '../email/templates/job-complete';
import { jobUpdated } from '../email/templates/job-updated';
import { paymentReceipt } from '../email/templates/payment-receipt';
import { refundIssued } from '../email/templates/refund-issued';
import { resetPassword } from '../email/templates/reset-password';
import { verifyEmail } from '../email/templates/verify-email';
import { welcome } from '../email/templates/welcome';

/**
 * What a customer could type into a name, address or note field. No digits:
 * a "name" with digits is treated as no name ("Hi there"), which would hide
 * the escaping this checks.
 */
const MARKUP = '<img src=x onerror=alert()>';
const ESCAPED = '&lt;img src=x onerror=alert()&gt;';
const when = new Date('2026-12-04T10:00:00Z');
const url = 'https://example.invalid/link';

const emails: Record<string, { subject: string; html: string }> = {
  welcome: welcome({ name: MARKUP, verifyUrl: url }),
  verifyEmail: verifyEmail({ name: MARKUP, verifyUrl: url }),
  resetPassword: resetPassword({ name: MARKUP, resetUrl: url }),
  driverWelcome: driverWelcome({ name: MARKUP, email: 'driver@isolated.invalid', password: 'Synthetic<1>', portalUrl: url }),
  bookingConfirmed: bookingConfirmed({
    customerName: MARKUP, refNumber: 'TYR-1', bookingType: 'scheduled', serviceType: MARKUP, scheduledAt: when,
    address: MARKUP, tyreSummary: MARKUP, quantity: 1, tyreLines: [MARKUP], trackingUrl: url,
  }),
  bookingConfirmedSummary: bookingConfirmed({
    customerName: 'Sam', refNumber: 'TYR-1', bookingType: 'emergency', serviceType: 'Fitting',
    address: '1 Test Street', tyreSummary: MARKUP, quantity: 1, trackingUrl: url,
  }),
  paymentReceipt: paymentReceipt({
    customerName: MARKUP, refNumber: 'TYR-1', invoiceDate: when,
    lineItems: [{ description: MARKUP, quantity: 1, unitPrice: 10, total: 10 }], subtotal: 10, total: 10,
  }),
  driverAssigned: driverAssigned({
    customerName: MARKUP, refNumber: 'TYR-1', driverName: MARKUP, driverPhone: MARKUP, scheduledFor: MARKUP, trackingUrl: url,
  }),
  bookingCancelled: bookingCancelled({ customerName: MARKUP, refNumber: 'TYR-1', reason: MARKUP, serviceType: MARKUP }),
  refundIssued: refundIssued({ customerName: MARKUP, amount: 10, refNumber: 'TYR-1', last4: MARKUP }),
  jobComplete: jobComplete({ customerName: MARKUP, refNumber: 'TYR-1', reviewUrl: url }),
  jobAssigned: jobAssigned({
    driverName: MARKUP, refNumber: 'TYR-1', customerAddress: MARKUP, customerLat: 55.8, customerLng: -4.2,
    tyreSizeDisplay: MARKUP, quantity: 1, tyreLines: [MARKUP], serviceType: MARKUP, customerPhone: MARKUP,
    tyrePhotoUrl: `https://example.invalid/photo.jpg"><b>x</b>`,
  }),
  jobCancelled: jobCancelled({ driverName: MARKUP, refNumber: 'TYR-1', customerAddress: MARKUP, reason: MARKUP }),
  jobUpdated: jobUpdated({
    driverName: MARKUP, refNumber: 'TYR-1', changedFields: MARKUP, customerAddress: MARKUP, customerPhone: MARKUP,
  }),
  adminNewBooking: adminNewBooking({
    refNumber: 'TYR-1', bookingType: 'emergency', serviceType: MARKUP, customerName: MARKUP, customerPhone: MARKUP,
    customerEmail: MARKUP, address: MARKUP, lat: 55.8, lng: -4.2, tyreSizeDisplay: MARKUP, quantity: 1,
    tyreLines: [MARKUP], total: 10,
  }, url),
  adminUrgentNoDriver: adminUrgentNoDriver({ refNumber: 'TYR-1', customerPhone: MARKUP, address: MARKUP, bookingUrl: url }),
  adminStaleAssignment: adminStaleAssignment({
    adminUrl: 'https://example.invalid',
    staleBookings: [{
      refNumber: 'TYR-1', customerName: MARKUP, customerPhone: '07000000000', address: MARKUP,
      assignedMinutesAgo: 45, driverName: MARKUP, driverOnline: false,
    }],
  }),
  invoice: invoiceEmail({
    customerName: MARKUP, invoiceNumber: 'INV-1', issueDate: when, dueDate: when, totalAmount: 10,
    companyName: MARKUP, viewUrl: url,
  }),
};

describe('email templates', () => {
  it.each(Object.keys(emails))('%s shows typed markup as text', (name) => {
    const { html } = emails[name];

    expect(html).toContain(ESCAPED);
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('"><b>x</b>');
  });

  it('greets a booking with no real name as "there"', () => {
    expect(jobComplete({ customerName: 'Walk-in customer', refNumber: 'TYR-1', reviewUrl: url }).html).toContain('Hi there,');
    expect(jobComplete({ customerName: 'Sam Smith', refNumber: 'TYR-1', reviewUrl: url }).html).toContain('Hi Sam Smith,');
  });

  it('escapes each value once', () => {
    const { html } = resetPassword({ name: `O'Brien & Sons`, resetUrl: url });

    expect(html).toContain('Hi O&#39;Brien &amp; Sons,');
    expect(html).not.toContain('&amp;amp;');
    expect(html).not.toContain('&amp;#39;');
  });

  it('keeps the subject as plain text', () => {
    const { subject } = invoiceEmail({
      customerName: 'Sam', invoiceNumber: 'INV-1', issueDate: when, dueDate: when, totalAmount: 10,
      companyName: 'Smith & Sons', viewUrl: url,
    });

    expect(subject).toBe('Invoice INV-1 from Smith & Sons');
  });

  it('escapes the hidden preview line', () => {
    const html = baseEmailTemplate({ preheader: `From ${MARKUP}`, content: '<p>Body</p>' });

    expect(html).toContain(`From ${ESCAPED}</span>`);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('<p>Body</p>');
  });
});
