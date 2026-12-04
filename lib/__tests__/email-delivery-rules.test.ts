import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  /** One entry per db.select() call, in order; an exhausted queue gives no rows. */
  selects: [] as unknown[][],
  inserts: [] as Record<string, unknown>[],
  updates: [] as Record<string, unknown>[],
  executes: 0,
  send: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      const rows = state.selects.shift() ?? [];
      const result = () => Object.assign(Promise.resolve(rows), { limit: async () => rows });
      return { from: () => ({ where: result }) };
    },
    insert: () => ({
      values: (value: Record<string, unknown>) => {
        state.inserts.push(value);
        return { returning: async () => [{ id: `row-${state.inserts.length}` }] };
      },
    }),
    update: () => ({
      set: (value: Record<string, unknown>) => {
        state.updates.push(value);
        return { where: async () => undefined };
      },
    }),
    execute: async () => {
      state.executes++;
      return { rows: [] };
    },
  },
}));
vi.mock('@/lib/email/sender', () => ({ sendWithFallback: state.send }));
vi.mock('@/lib/security/cron-auth', () => ({ isAuthorizedCronRequest: () => true }));
vi.mock('@/lib/customer-booking-access', () => ({
  buildCustomerBookingTrackingUrl: async () => 'https://example.invalid/track?a=1&b=2',
}));
vi.mock('@/lib/groq', () => ({ askGroqJSON: async () => null }));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: async () => undefined }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }),
  getClientIp: () => 'test-ip',
  HONEYPOT_FIELD: 'companyWebsite',
  isHoneypotFilled: () => false,
  logSecurityRejection: () => undefined,
  RATE_LIMITS: { contact: {} },
  rateLimitedResponse: () => new Response(null, { status: 429 }),
  suspiciousSubmissionResponse: () => new Response(null, { status: 400 }),
  validationErrorResponse: () => new Response(null, { status: 400 }),
}));

import { POST as contact } from '@/app/api/contact/route';
import { GET as bookingReminders } from '@/app/api/cron/booking-reminders/route';
import { deliverPasswordReset } from '@/lib/auth/account-recovery';
import { sendEmail } from '@/lib/email/resend';
import { sendAdminEmailAlert } from '@/lib/notifications/send-admin-email-alert';

const MARKUP = '<img src=x onerror=alert(1)>';
const ENV_KEYS = ['ADMIN_EMAIL', 'ZEPTOMAIL_API_KEY', 'ZEPTOMAIL_FROM_EMAIL', 'ADMIN_ALERT_TO_EMAIL'] as const;
const sentHtml = () => state.send.mock.calls.map(([options]) => options.html as string);

beforeEach(() => {
  vi.clearAllMocks();
  state.selects = [];
  state.inserts = [];
  state.updates = [];
  state.executes = 0;
  state.send.mockResolvedValue({ success: true, provider: 'zeptomail', messageId: 'm-1' });
});
afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

describe('notification record', () => {
  const email = { to: 'sam@isolated.invalid', subject: 'Subject', html: '<p>Hi</p>', notificationId: 'n-1' };

  it('marks a placeholder address as skipped, not failed', async () => {
    state.send.mockResolvedValue({ success: false, provider: 'zeptomail', error: 'Recipient email blocked: placeholder', recipientBlocked: true });

    const result = await sendEmail(email);

    expect(result.success).toBe(false);
    expect(state.updates).toMatchObject([{ status: 'skipped', lastError: 'Recipient email blocked: placeholder' }]);
  });

  it('marks a provider rejection as failed', async () => {
    state.send.mockResolvedValue({ success: false, provider: 'zeptomail', error: 'ZeptoMail error 429' });

    await sendEmail(email);

    expect(state.updates).toMatchObject([{ status: 'failed', lastError: 'ZeptoMail error 429' }]);
  });
});

describe('password reset link', () => {
  const user = { id: '11111111-1111-4111-8111-111111111111', email: 'sam@isolated.invalid', name: `O'Brien <b>` };

  it('is removed when the email was certainly not sent', async () => {
    state.send.mockResolvedValue({ success: false, provider: 'zeptomail', error: 'ZeptoMail error 429' });

    expect(await deliverPasswordReset(user, 'token', 'hash')).toBe(false);
    expect(state.executes).toBe(1);
  });

  it('stays valid when the send timed out and the email may still arrive', async () => {
    state.send.mockResolvedValue({ success: false, provider: 'zeptomail', error: 'ZeptoMail request timed out', mayHaveSent: true });

    expect(await deliverPasswordReset(user, 'token', 'hash')).toBe(false);
    expect(state.executes).toBe(0);
  });

  it('stays valid after a normal send, with the name escaped once', async () => {
    expect(await deliverPasswordReset(user, 'token', 'hash')).toBe(true);
    expect(state.executes).toBe(0);
    expect(sentHtml()[0]).toContain('Hi O&#39;Brien &lt;b&gt;,');
  });
});

describe('booking reminder job', () => {
  const booking = (id: string) => ({
    id, refNumber: `TYR-${id}`, customerName: 'Sam', customerEmail: 'sam@isolated.invalid',
    scheduledAt: new Date('2026-12-05T10:00:00Z'), serviceType: 'fit', addressLine: '1 Test Street',
    userId: null, sourceApp: null,
  });
  const run = async () => (await bookingReminders(new Request('https://example.invalid/api/cron'))).json();

  it('does not remind a customer who was reminded earlier the same day', async () => {
    state.selects = [[booking('a'), booking('b')], [{ id: 'earlier' }], []];

    expect(await run()).toEqual({ reminders: 1, failed: 0, alreadyReminded: 1 });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.send.mock.calls[0][0].subject).toContain('TYR-b');
    expect(state.inserts).toHaveLength(1);
  });

  it('does not count a reminder that was not sent', async () => {
    state.selects = [[booking('a')], []];
    state.send.mockResolvedValue({ success: false, provider: 'zeptomail', error: 'ZeptoMail error 401' });

    expect(await run()).toEqual({ reminders: 0, failed: 1, alreadyReminded: 0 });
  });
});

describe('contact form', () => {
  it('shows typed markup as text in both emails', async () => {
    process.env.ADMIN_EMAIL = 'office@isolated.invalid';

    const response = await contact(new Request('https://example.invalid/api/contact', {
      method: 'POST',
      body: JSON.stringify({ name: MARKUP, email: 'sam@isolated.invalid', phone: '<b>07000</b>', message: 'Hello <b>there</b>\nline two' }),
    }));

    expect(response.status).toBe(201);
    const [toOffice, toVisitor] = sentHtml();
    expect(toOffice).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(toOffice).toContain('&lt;b&gt;07000&lt;/b&gt;');
    expect(toOffice).toContain('Hello &lt;b&gt;there&lt;/b&gt;<br>line two');
    expect(toVisitor).toContain('Thank you, &lt;img src=x onerror=alert(1)&gt;');
    for (const html of [toOffice, toVisitor]) expect(html).not.toContain('<img src=x');
  });
});

describe('admin alert email', () => {
  it('goes through the shared sender', async () => {
    process.env.ZEPTOMAIL_API_KEY = 'synthetic-key';
    process.env.ADMIN_ALERT_TO_EMAIL = 'office@isolated.invalid';
    process.env.ZEPTOMAIL_FROM_EMAIL = 'alerts@isolated.invalid';

    await sendAdminEmailAlert({
      notificationId: 'n-1', createdAtIso: '2026-12-04T10:00:00Z', type: 'booking.created',
      title: 'New booking', body: 'Body', entityType: 'booking', entityId: 'b-1',
      metadata: { refNumber: 'TYR-1', customerName: MARKUP },
    });

    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.send.mock.calls[0][0]).toMatchObject({
      to: 'office@isolated.invalid',
      sender: { name: 'Tyre Rescue', address: 'alerts@isolated.invalid' },
    });
    expect(sentHtml()[0]).not.toContain('<img src=x');
  });
});
