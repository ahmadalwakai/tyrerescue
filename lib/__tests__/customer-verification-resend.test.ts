// Only synthetic accounts, mocked storage and mocked mail delivery.
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: vi.fn(), values: vi.fn(), send: vi.fn(), limit: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: { insert: () => ({ values: state.values }) } }));
vi.mock('@/lib/auth', () => ({ authMobile: vi.fn(), signMobileToken: vi.fn() }));
vi.mock('@/lib/auth/mobile-token', () => ({ serverSigningSecret: vi.fn() }));
vi.mock('@/lib/auth/account-recovery', () => ({ issueAccountRecoveryToken: (kind: string, userId: string, email: string, tokenHash: string) => state.values({ kind, userId, email, tokenHash }) }));
vi.mock('@/lib/payments/payment-summary', () => ({ getBookingPaymentSummary: vi.fn(), isPaymentFullySettledForInvoice: vi.fn() }));
vi.mock('@/lib/config/site', () => ({ getOutboundUrl: () => 'https://example.invalid' }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: state.send }));
vi.mock('@/lib/email/templates', () => ({
  welcome: ({ verifyUrl }: { verifyUrl: string }) => ({ subject: 'Welcome', html: verifyUrl }),
  verifyEmail: ({ verifyUrl }: { verifyUrl: string }) => ({ subject: 'Verify', html: verifyUrl }),
}));
vi.mock('@/app/api/mobile/customer/_lib', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/api/mobile/customer/_lib')>(),
  getCustomerMobileUser: state.user,
}));
vi.mock('@/lib/security', () => ({
  checkRateLimit: state.limit, getClientIp: () => 'synthetic-ip',
  rateLimitedResponse: ({ retryAfterSeconds }: { retryAfterSeconds: number }) => Response.json({ error: 'Too many attempts' }, {
    status: 429, headers: { 'Retry-After': String(retryAfterSeconds), 'Cache-Control': 'no-store' },
  }),
}));

import { POST } from '@/app/api/mobile/customer/auth/resend-verification/route';
import { sendCustomerVerification } from '@/app/api/mobile/customer/_lib';

const user = { id: 'synthetic-customer', role: 'customer', name: 'Test Customer', email: 'customer@example.invalid', emailVerified: false };
const request = (body: unknown = {}, bearer = 'synthetic-session') => new Request('https://example.invalid/api/mobile/customer/auth/resend-verification', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  state.user.mockReset().mockResolvedValue({ ...user });
  state.values.mockReset().mockResolvedValue({ id: user.id, email: user.email });
  state.send.mockReset().mockResolvedValue({ success: true });
  state.limit.mockReset().mockResolvedValue({ ok: true, remaining: 1, retryAfterSeconds: 0 });
});

describe('customer verification recovery', () => {
  it('requires a bearer and a currently authenticated customer before sending', async () => {
    expect((await POST(request({}, ''))).status).toBe(401);
    expect(state.user).not.toHaveBeenCalled();
    for (const actor of [null, { ...user, role: 'admin' }]) {
      state.user.mockResolvedValueOnce(actor);
      expect((await POST(request())).status).toBe(401);
    }
    expect(state.send).not.toHaveBeenCalled(); expect(state.values).not.toHaveBeenCalled();
  });

  it.each([null, [], { email: 'another@example.invalid' }, { userId: 'another' }])('rejects recipient overrides and malformed bodies: %j', async body => {
    expect((await POST(request(body))).status).toBe(400);
    expect(state.send).not.toHaveBeenCalled(); expect(state.limit).not.toHaveBeenCalled();
  });

  it('uses the stored email, sends only verification, and persists only its token hash', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toMatchObject({ success: true });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.send.mock.calls[0][0]).toMatchObject({ to: user.email, userId: user.id, type: 'verify-email' });
    const url = new URL(state.send.mock.calls[0][0].html);
    const rawToken = url.pathname.split('/').at(-1)!;
    const stored = state.values.mock.calls[0][0];
    expect(url.origin).toBe('https://example.invalid');
    expect(stored).toMatchObject({ kind: 'verification', userId: user.id, email: user.email, tokenHash: createHash('sha256').update(rawToken).digest('hex') });
    expect(JSON.stringify(stored)).not.toContain(rawToken);
    expect(state.limit.mock.calls).toEqual([
      ['register:customer-verification:ip:synthetic-ip', { limit: 10, windowMs: 3_600_000 }],
      ['register:customer-verification:hour:synthetic-customer', { limit: 5, windowMs: 3_600_000 }],
      ['register:customer-verification:minute:synthetic-customer', { limit: 1, windowMs: 60_000 }],
    ]);
  });

  it('does not send another verification after the account is verified', async () => {
    state.user.mockResolvedValueOnce({ ...user, emailVerified: true });
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ success: true, alreadyVerified: true });
    expect(state.send).not.toHaveBeenCalled(); expect(state.values).not.toHaveBeenCalled();
  });

  it('returns the limiter retry interval and never sends when throttled', async () => {
    state.limit.mockResolvedValueOnce({ ok: false, retryAfterSeconds: 37 });
    const response = await POST(request());
    expect(response.status).toBe(429); expect(response.headers.get('retry-after')).toBe('37');
    expect(state.send).not.toHaveBeenCalled(); expect(state.values).not.toHaveBeenCalled();
  });

  it('reports mail-provider rejection instead of a false success, without retrying', async () => {
    state.send.mockResolvedValueOnce({ success: false });
    expect((await POST(request())).status).toBe(503);
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it('fails safely if account or token storage is unavailable', async () => {
    state.user.mockRejectedValueOnce(new Error('Synthetic read failure'));
    expect((await POST(request())).status).toBe(503);
    state.values.mockRejectedValueOnce(new Error('Synthetic write failure'));
    expect((await POST(request())).status).toBe(503);
    expect(state.send).not.toHaveBeenCalled();
  });

  it('retains the original welcome plus verification behavior for registration', async () => {
    expect(await sendCustomerVerification(user)).toBe(true);
    expect(state.send.mock.calls.map(([input]) => input.type)).toEqual(['welcome', 'verify-email']);
  });
});
