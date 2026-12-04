import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  select: vi.fn(),
  insert: vi.fn(),
  reset: vi.fn(),
  send: vi.fn(),
  rejection: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      state.select();
      return { from: () => ({ where: () => ({ limit: async () => (state.user ? [state.user] : []) }) }) };
    },
    insert: () => ({
      values: (value: Record<string, unknown>) => {
        state.insert(value);
        return { returning: async () => [{ id: 'new-user', name: value.name, email: value.email }] };
      },
    }),
  },
}));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }),
  getClientIp: () => 'test-ip',
  RATE_LIMITS: { register: {}, forgotPassword: {} },
  logSecurityRejection: state.rejection,
  rateLimitedResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/auth/account-recovery', () => ({
  sendAccountPasswordReset: state.reset,
  issueAccountRecoveryToken: async () => ({ id: 'new-user' }),
}));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: state.send }));
vi.mock('@/lib/email/templates', () => ({
  welcome: ({ name }: { name: string }) => ({ subject: 'Welcome', html: name }),
  verifyEmail: ({ name }: { name: string }) => ({ subject: 'Verify', html: name }),
}));
vi.mock('@/lib/config/site', () => ({ getOutboundUrl: () => 'https://example.invalid' }));
vi.mock('@/app/api/mobile/customer/_lib', () => ({
  buildCustomerSessionPayload: async () => ({}),
  sendCustomerVerification: state.send,
}));

import { POST as webRegister } from '@/app/api/auth/register/route';
import { POST as mobileForgot } from '@/app/api/mobile/customer/auth/forgot-password/route';
import { POST as mobileRegister } from '@/app/api/mobile/customer/auth/register/route';
import { looksMachineMadeName, MACHINE_NAME_MESSAGE } from '@/lib/security/signup-abuse';

const request = (body: unknown) =>
  new Request('https://example.invalid/api', { method: 'POST', body: JSON.stringify(body) });
const signup = (extra: Record<string, unknown> = {}) => ({
  name: 'Sam Taylor',
  email: 'sam@isolated.invalid',
  password: 'Synthetic123',
  ...extra,
});
// The route is typed for NextRequest and only reads what Request has.
const web = (body: unknown) => webRegister(request(body) as Parameters<typeof webRegister>[0]);

beforeEach(() => {
  vi.clearAllMocks();
  state.user = null;
});

describe('machine-made names', () => {
  it.each(['qLmXbTrVwaZk', 'HbGtRfVcDeWsXa', '  zXcVbNmAsDfG  '])('refuses %j', (name) => {
    expect(looksMachineMadeName(name)).toBe(true);
  });

  it.each([
    'Sam Taylor', 'Mohammed', 'Christopher', 'McDonald', 'DeShawnMarcus', 'Anne-Marie',
    'ALEXANDERSMITH', 'alexandersmith', 'محمد العلي', 'qLmX',
  ])('accepts %j', (name) => {
    expect(looksMachineMadeName(name)).toBe(false);
  });
});

describe('website registration', () => {
  it('creates nothing and sends nothing when the hidden field is filled', async () => {
    const response = await web(signup({ companyWebsite: 'https://spam.invalid' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
    expect(state.select).not.toHaveBeenCalled();
    expect(state.insert).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('refuses a machine-made name before touching the database', async () => {
    const response = await web(signup({ name: 'qLmXbTrVwaZk' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: MACHINE_NAME_MESSAGE });
    expect(state.select).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('still registers a person and sends the welcome and verification emails', async () => {
    const response = await web(signup({ companyWebsite: '' }));

    expect(response.status).toBe(200);
    expect(state.insert).toHaveBeenCalledTimes(1);
    // The templates escape the name; see email-template-escaping.test.ts.
    expect(state.send.mock.calls.map(([input]) => input.html)).toEqual(['Sam Taylor', 'Sam Taylor']);
  });
});

describe('app registration', () => {
  it('refuses a machine-made name', async () => {
    const response = await mobileRegister(request(signup({ name: 'qLmXbTrVwaZk' })));

    expect(response.status).toBe(400);
    expect(state.insert).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });
});

describe('app password reset', () => {
  it.each(['customer', 'admin', 'driver'])('sends the link to a %s address', async (role) => {
    state.user = { id: 'user', email: 'sam@isolated.invalid', name: 'Sam', role };

    const response = await mobileForgot(request({ email: 'sam@isolated.invalid' }));

    expect(response.status).toBe(200);
    expect(state.reset).toHaveBeenCalledWith(state.user);
  });

  it('gives the same answer and sends nothing for an unknown address', async () => {
    const response = await mobileForgot(request({ email: 'nobody@isolated.invalid' }));

    expect(await response.json()).toMatchObject({ success: true });
    expect(state.reset).not.toHaveBeenCalled();
  });
});
