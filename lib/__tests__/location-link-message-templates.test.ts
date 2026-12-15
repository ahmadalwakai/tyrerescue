import { describe, expect, it } from 'vitest';
import {
  buildBookingConfirmationSmsMessage,
  buildLocationCopyMessage,
  buildLocationEmailBody,
  buildLocationSmsMessage,
  buildLocationWhatsAppMessage,
  greetingName,
} from '@/lib/quick-book-message-templates';

const link = 'https://www.tyrerescue.uk/locate/abc';

describe('greetingName', () => {
  it.each([
    ['Walk-in customer', 'there'],
    ['Walk-in', 'there'],
    ['walk-in customer', 'there'],
    ['', 'there'],
    [null, 'there'],
    ['   ', 'there'],
    ['07423 262955', 'there'],
    ['Customer', 'there'],
    ['Sam Smith', 'Sam'],
    ['  Aisha  ', 'Aisha'],
  ])('%j -> %s', (name, expected) => {
    expect(greetingName(name)).toBe(expected);
  });
});

describe('the location link messages', () => {
  it('never greets a placeholder name, in any channel', () => {
    const ctx = { customerName: 'Walk-in customer', locationLink: link, serviceType: 'fit' as const };
    for (const text of [buildLocationCopyMessage(ctx), buildLocationSmsMessage(ctx), buildLocationWhatsAppMessage(ctx), buildLocationEmailBody(ctx)]) {
      expect(text).toMatch(/^Hi there\b/);
      expect(text).not.toMatch(/Walk-in/);
      expect(text).toContain(link);
    }
    expect(buildBookingConfirmationSmsMessage({ customerName: 'Walk-in customer', refNumber: 'TR-1', trackingUrl: link })).toContain('Hi there,');
  });

  it('tells the customer the link is the whole booking', () => {
    const copy = buildLocationCopyMessage({ customerName: 'Sam Smith', locationLink: link, serviceType: 'fit', expiryHours: 2 });
    expect(copy).toBe(`Hi Sam,

Tyre Rescue here! You can book your mobile tyre fitting in about a minute. Tap this link to share your location, send your tyre size and see your price, then pay securely on the same page:

${link}

This link expires in 2 hours.

Thanks,
Tyre Rescue
0333 015 2519`);
    expect(buildLocationWhatsAppMessage({ customerName: 'Sam', locationLink: link, serviceType: 'fit' })).toContain('🛞 Send your tyre size');
  });

  it('asks for the tyre size on a repair, as the page does', () => {
    const ctx = { customerName: 'Sam', locationLink: link, serviceType: 'repair' as const };
    expect(buildLocationWhatsAppMessage(ctx)).toContain('tyre size');
    expect(buildLocationSmsMessage(ctx)).toContain('tyre size');
    expect(buildLocationCopyMessage(ctx)).toContain('tyre size');
  });

  it('does not ask for a tyre size on a job without a new tyre', () => {
    const ctx = { customerName: 'Sam', locationLink: link, serviceType: 'locking_nut' as const };
    expect(buildLocationWhatsAppMessage(ctx)).not.toContain('tyre size');
    expect(buildLocationSmsMessage(ctx)).not.toContain('tyre size');
    expect(buildLocationCopyMessage(ctx)).not.toContain('tyre size');
  });

  it('keeps the SMS in plain characters', () => {
    const sms = buildLocationSmsMessage({ customerName: 'Walk-in customer', locationLink: link, serviceType: 'fit' });
    expect(sms).toMatch(/^[\x20-\x7E]+$/);
  });
});
