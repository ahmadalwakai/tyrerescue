import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Both providers run for real against a stubbed fetch, so the tests see exactly
// which requests leave the server.
const config = vi.hoisted(() => ({ zeptoKey: 'test-zepto-key', resendKey: 'test-resend-key' }));

vi.mock('../email/config', () => ({
  emailConfig: {
    zeptomail: {
      get apiKey() { return config.zeptoKey; },
      fromEmail: 'noreply@tyrerescue.uk',
      apiUrl: 'https://zepto.test/email',
    },
    resend: {
      get apiKey() { return config.resendKey; },
      apiUrl: 'https://resend.test/emails',
    },
  },
  get hasZeptoMail() { return config.zeptoKey.length > 0; },
  get hasResend() { return config.resendKey.length > 0; },
  getPrimaryProvider: () => (config.zeptoKey ? 'zeptomail' : null),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { sendWithFallback, _resetProviders } from '../email/sender';

const kerbside = {
  to: 'customer@gmail.com',
  subject: 'Booking confirmed',
  html: '<p>Hi</p>',
  sender: {
    name: 'Kerbside Tyres',
    backup: { address: 'bookings@notify.kerbsidetyres.uk', replyTo: 'support@kerbsidetyres.uk' },
  },
};

const reply = (status: number, payload: unknown = {}, headers: Record<string, string> = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  json: async () => payload,
});

const urls = () => mockFetch.mock.calls.map(([url]) => url);

/** Answers by provider, so retries of one provider all get the same answer. */
const answer = (zepto: () => unknown, resend: () => unknown = () => reply(200, { id: 're-1' })) => {
  mockFetch.mockImplementation(async (url: string) => (url.startsWith('https://zepto.test') ? zepto() : resend()));
};

describe('Resend backup', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeEach(() => {
    mockFetch.mockReset();
    config.zeptoKey = 'test-zepto-key';
    config.resendKey = 'test-resend-key';
    _resetProviders();
  });

  afterAll(() => warn.mockRestore());

  it('is not touched while ZeptoMail works', async () => {
    answer(() => reply(200, { request_id: 'z-1' }));

    const result = await sendWithFallback(kerbside);

    expect(result).toMatchObject({ success: true, provider: 'zeptomail', fallbackUsed: false });
    expect(urls()).toEqual(['https://zepto.test/email']);
  });

  it('sends from the backup address when ZeptoMail rejects the message', async () => {
    answer(() => reply(401));

    const result = await sendWithFallback(kerbside);

    expect(result).toMatchObject({ success: true, provider: 'resend', messageId: 're-1', fallbackUsed: true });
    expect(result.attemptedProviders).toEqual(['zeptomail', 'resend']);
    expect(result.error).toBeUndefined();

    const [url, init] = mockFetch.mock.calls[1];
    expect(url).toBe('https://resend.test/emails');
    expect(init.headers.Authorization).toBe('Bearer test-resend-key');
    expect(JSON.parse(init.body)).toEqual({
      from: 'Kerbside Tyres <bookings@notify.kerbsidetyres.uk>',
      to: ['customer@gmail.com'],
      subject: 'Booking confirmed',
      html: '<p>Hi</p>',
      reply_to: 'support@kerbsidetyres.uk',
    });
  });

  it('takes over after the ZeptoMail retries when ZeptoMail is down', async () => {
    answer(() => reply(503));

    const result = await sendWithFallback(kerbside);

    expect(result).toMatchObject({ success: true, provider: 'resend' });
    expect(urls()).toEqual([
      'https://zepto.test/email',
      'https://zepto.test/email',
      'https://zepto.test/email',
      'https://resend.test/emails',
    ]);
  });

  it('does not send a second copy after a ZeptoMail timeout', async () => {
    answer(() => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });

    const result = await sendWithFallback(kerbside);

    expect(result).toMatchObject({ success: false, error: 'ZeptoMail request timed out', fallbackUsed: false });
    expect(urls()).toEqual(['https://zepto.test/email']);
  });

  it('is the only provider when ZeptoMail is not configured', async () => {
    config.zeptoKey = '';
    answer(() => reply(500));

    const result = await sendWithFallback(kerbside);

    expect(result).toMatchObject({ success: true, provider: 'resend', fallbackUsed: true });
    expect(result.attemptedProviders).toEqual(['resend']);
    expect(urls()).toEqual(['https://resend.test/emails']);
  });

  it('leaves senders without a backup address on ZeptoMail alone', async () => {
    answer(() => reply(401));

    const result = await sendWithFallback({ ...kerbside, sender: { name: 'Tyre Rescue' } });

    expect(result).toMatchObject({ success: false, provider: 'zeptomail' });
    expect(urls()).toEqual(['https://zepto.test/email']);
  });

  it('stays off until RESEND_API_KEY is set', async () => {
    config.resendKey = '';
    answer(() => reply(401));

    const result = await sendWithFallback(kerbside);

    expect(result).toMatchObject({ success: false, provider: 'zeptomail', error: 'ZeptoMail error 401' });
    expect(urls()).toEqual(['https://zepto.test/email']);
  });

  it('reports both failures without the provider message', async () => {
    answer(
      () => reply(401),
      () => reply(403, { name: 'validation_error', message: 'customer@gmail.com is not allowed' }),
    );

    const result = await sendWithFallback(kerbside);

    expect(result.success).toBe(false);
    expect(result.error).toBe('ZeptoMail error 401; Resend error 403 (validation_error)');
    expect(result.attemptedProviders).toEqual(['zeptomail', 'resend']);
  });

  it('sends attachments as base64', async () => {
    answer(() => reply(401));

    await sendWithFallback({
      ...kerbside,
      attachments: [{ filename: 'receipt.pdf', content: Buffer.from('pdf'), contentType: 'application/pdf' }],
    });

    expect(JSON.parse(mockFetch.mock.calls[1][1].body).attachments).toEqual([
      { filename: 'receipt.pdf', content: 'cGRm', content_type: 'application/pdf' },
    ]);
  });
});
