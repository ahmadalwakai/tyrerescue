import { afterEach, describe, expect, it } from 'vitest';
import {
  KERBSIDE_MESSAGE_BRAND,
  TYRE_RESCUE_MESSAGE_BRAND,
  getCustomerTrackingOrigin,
  getMessageBrand,
  getMessageSender,
  getSmsSenderId,
  type BrandedEmail,
} from '../config/message-brand';
import { getOutboundUrl } from '../config/site';
import { baseEmailTemplate } from '../email/templates/base';
import { bookingCancelled } from '../email/templates/booking-cancelled';
import { bookingConfirmed } from '../email/templates/booking-confirmed';
import { bookingRescheduled } from '../email/templates/booking-rescheduled';
import { driverAssigned } from '../email/templates/driver-assigned';
import { jobComplete } from '../email/templates/job-complete';
import { paymentReceipt } from '../email/templates/payment-receipt';
import { refundIssued } from '../email/templates/refund-issued';
import { buildBookingConfirmationSmsMessage, buildTrackingSmsMessage } from '../quick-book-message-templates';

const KERBSIDE = 'kerbside_tyres';
const when = new Date('2026-12-03T10:00:00Z');
const base = { customerName: 'Sam Test', refNumber: 'TYR-2026-ABC', trackingUrl: 'https://example.test/t' };

/** Every customer email of a booking, rendered for one booking source. */
const renderAll = (sourceApp?: string | null): Record<string, BrandedEmail> => ({
  confirmed: bookingConfirmed({ ...base, sourceApp, bookingType: 'scheduled', serviceType: 'tyre_fitting', scheduledAt: when, address: '1 Test St', tyreSummary: '205/55R16', quantity: 2 }),
  receipt: paymentReceipt({ ...base, sourceApp, invoiceDate: when, lineItems: [{ description: 'Tyre', quantity: 1, unitPrice: 100, total: 100 }], subtotal: 100, vatAmount: 0, total: 100, vatRegistered: false, vatNumber: '' }),
  assigned: driverAssigned({ ...base, sourceApp, driverName: 'Alex', driverPhone: '07000000000', scheduledFor: 'Thursday 3 December, 10:00' }),
  cancelled: bookingCancelled({ ...base, sourceApp, reason: 'Customer request', serviceType: 'tyre_replacement', scheduledAt: 'Thursday 3 December, 10:00' }),
  rescheduled: bookingRescheduled({ ...base, sourceApp, previousTime: 'Thursday 3 December, 10:00', newTime: 'Friday 4 December, 12:00' }),
  refund: refundIssued({ ...base, sourceApp, amount: 50, last4: '4242' }),
  complete: jobComplete({ ...base, sourceApp, reviewUrl: 'https://example.test/review' }),
});

const ENV_KEYS = ['KERBSIDE_FROM_EMAIL', 'VOODOO_SMS_SENDER_ID_KERBSIDE'] as const;
afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

describe('getMessageBrand', () => {
  it('gives Kerbside bookings the Kerbside brand, under any spelling of the source', () => {
    for (const source of ['kerbside_tyres', 'kerbside', 'Kerbside-Tyres', 'kerbsidetyres']) {
      expect(getMessageBrand(source)).toBe(KERBSIDE_MESSAGE_BRAND);
    }
  });

  it('keeps every other source on the Tyre Rescue brand', () => {
    for (const source of [undefined, null, '', 'tyre_rescue', 'tyrerescue', 'duke_street_tyres', 'assisted_chat', 'something_new']) {
      expect(getMessageBrand(source)).toBe(TYRE_RESCUE_MESSAGE_BRAND);
    }
  });
});

describe('getCustomerTrackingOrigin', () => {
  it('sends a Kerbside customer to kerbsidetyres.uk', () => {
    expect(getCustomerTrackingOrigin(KERBSIDE)).toBe('https://kerbsidetyres.uk');
  });

  it('leaves every other source on the origin it had', () => {
    for (const source of [undefined, null, 'tyre_rescue', 'duke_street_tyres', 'something_new']) {
      expect(getCustomerTrackingOrigin(source)).toBe(getOutboundUrl(source));
    }
  });
});

describe('senders', () => {
  it('names the email sender after the brand and keeps the default address until a Kerbside one is set', () => {
    expect(getMessageSender(undefined)).toEqual({ name: 'Tyre Rescue' });
    expect(getMessageSender('duke_street_tyres')).toEqual({ name: 'Tyre Rescue' });
    const backup = { address: 'bookings@notify.kerbsidetyres.uk', replyTo: 'support@kerbsidetyres.uk' };
    expect(getMessageSender(KERBSIDE)).toEqual({ name: 'Kerbside Tyres', address: undefined, backup });

    process.env.KERBSIDE_FROM_EMAIL = ' bookings@kerbsidetyres.uk ';
    expect(getMessageSender(KERBSIDE)).toEqual({ name: 'Kerbside Tyres', address: 'bookings@kerbsidetyres.uk', backup });
    expect(getMessageSender(undefined)).toEqual({ name: 'Tyre Rescue' });
  });

  it('uses a Kerbside SMS sender name only when one is registered', () => {
    expect(getSmsSenderId(KERBSIDE)).toBeUndefined();

    process.env.VOODOO_SMS_SENDER_ID_KERBSIDE = 'Kerbside';
    expect(getSmsSenderId(KERBSIDE)).toBe('Kerbside');
    expect(getSmsSenderId(undefined)).toBeUndefined();
    expect(getSmsSenderId('tyre_rescue')).toBeUndefined();
  });
});

describe('customer emails for a Kerbside booking', () => {
  const emails = renderAll(KERBSIDE);

  it.each(Object.keys(emails))('%s speaks as Kerbside Tyres', (name) => {
    const { subject, html, sender } = emails[name];

    expect(sender.name).toBe('Kerbside Tyres');
    expect(html).toContain('<title>Kerbside Tyres</title>');
    expect(html).toContain('https://kerbsidetyres.uk/brand/logo-512.png');
    expect(html).toContain('<strong>Kerbside Tyres</strong>');
    expect(html).toContain('href="https://kerbsidetyres.uk/privacy"');
    expect(html).toContain('href="https://kerbsidetyres.uk/terms"');
    expect(html).toContain('<p>Kerbside Tyres is a trading name operated by Tyre Rescue.</p>');

    // The only mention of Tyre Rescue is the line saying who operates the brand.
    const withoutLegalLine = html.replace('Kerbside Tyres is a trading name operated by Tyre Rescue.', '');
    expect(withoutLegalLine).not.toMatch(/tyre\s*rescue/i);
    expect(subject).not.toMatch(/tyre\s*rescue/i);
    expect(html).not.toContain('(24/7)');
    expect(html).not.toContain('Emergency Mobile Tyre Fitting');
  });

  it('gives the phone number alone where Tyre Rescue gives a support mailbox', () => {
    expect(emails.cancelled.html).toContain('please contact us on <strong>0333 015 2519</strong>.');
    expect(emails.cancelled.html).not.toContain('or email');
  });

  it('names the brand in the body where the wording does', () => {
    expect(emails.rescheduled.html).toContain('your Kerbside Tyres booking');
    expect(emails.complete.html).toContain('Thank you for choosing Kerbside Tyres.');
  });
});

describe('customer emails for every other booking', () => {
  const emails = renderAll(undefined);

  it.each(Object.keys(emails))('%s still speaks as Tyre Rescue', (name) => {
    const { html, sender } = emails[name];

    expect(sender).toEqual({ name: 'Tyre Rescue' });
    expect(html).toContain('<title>Tyre Rescue</title>');
    expect(html).toContain('src="https://www.tyrerescue.uk/logo.svg"');
    expect(html).toContain('<div style="font-size: 14px; color: #A1A1AA; margin-top: 8px;">Emergency Mobile Tyre Fitting</div>');
    expect(html).toContain('<p>Phone and WhatsApp: 0131 287 7618 (24/7)</p>');
    expect(html).toContain('<p>Workshop: 8am to Midnight, Every Day</p>');
    expect(html).toContain(`href="${getOutboundUrl()}/privacy-policy"`);
    expect(html).toContain(`href="${getOutboundUrl()}/terms-of-service"`);
    expect(html).not.toMatch(/kerbside/i);
    expect(html).not.toContain('trading name');
  });

  it('renders the same email whether the source is missing, Tyre Rescue or another existing brand', () => {
    for (const source of [null, 'tyre_rescue', 'duke_street_tyres', 'something_new']) {
      const other = renderAll(source);
      for (const name of Object.keys(emails)) {
        expect(other[name]).toEqual(emails[name]);
      }
    }
  });

  it('keeps the support mailbox and the brand wording', () => {
    expect(emails.cancelled.html).toContain('please contact us on <strong>0131 287 7618</strong> or email <strong>support@tyrerescue.uk</strong>.');
    expect(emails.rescheduled.html).toContain('your Tyre Rescue booking');
    expect(emails.complete.html).toContain('Thank you for choosing Tyre Rescue.');
  });
});

describe('baseEmailTemplate', () => {
  it('lets a caller override the site the footer links to, for either brand', () => {
    const html = baseEmailTemplate({ content: '<p>x</p>', siteUrl: 'https://example.test', brand: KERBSIDE_MESSAGE_BRAND });

    expect(html).toContain('href="https://example.test/privacy"');
  });
});

describe('customer texts', () => {
  it('keeps the Tyre Rescue wording when no brand is given', () => {
    expect(buildBookingConfirmationSmsMessage(base)).toBe(
      'Tyre Rescue - Ref TYR-2026-ABC. Hi Sam, your booking is confirmed! Track your technician here: https://example.test/t',
    );
    expect(buildTrackingSmsMessage(base)).toContain('your Tyre Rescue technician is on the way!');
  });

  it('names the brand it is given', () => {
    const brandName = getMessageBrand(KERBSIDE).name;

    expect(buildBookingConfirmationSmsMessage({ ...base, brandName })).toBe(
      'Kerbside Tyres - Ref TYR-2026-ABC. Hi Sam, your booking is confirmed! Track your technician here: https://example.test/t',
    );
    expect(buildTrackingSmsMessage({ ...base, brandName })).not.toMatch(/tyre rescue/i);
  });
});
