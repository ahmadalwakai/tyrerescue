import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  select: vi.fn(),
  insert: vi.fn(),
  reset: vi.fn(),
  notice: vi.fn(),
  send: vi.fn(),
  rejection: vi.fn(),
  bot: vi.fn(),
}));

vi.mock('botid/server', () => ({ checkBotId: state.bot }));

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
vi.mock('@/lib/auth/staff-in-customer-apps', async (original) => ({
  ...await original<typeof import('@/lib/auth/staff-in-customer-apps')>(),
  sendStaffAppResetNotice: state.notice,
}));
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
import { BOT_CHECK_MESSAGE, failsBotCheck } from '@/lib/security/bot-check';
import { BOT_CHECK_LEVEL, BOT_PROTECTED_ROUTES, type BotProtectedPath } from '@/lib/security/bot-protected-routes';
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
  state.bot.mockResolvedValue({ isBot: false, isHuman: true, isVerifiedBot: false, bypassed: false });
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

describe('browser check on website registration', () => {
  it('refuses a request the check calls automated, before touching the database', async () => {
    state.bot.mockResolvedValue({ isBot: true, isHuman: false, isVerifiedBot: false, bypassed: false });

    const response = await web(signup());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: BOT_CHECK_MESSAGE });
    expect(state.rejection).toHaveBeenCalledWith(expect.objectContaining({ reason: 'bot_check', status: 403 }));
    expect(state.select).not.toHaveBeenCalled();
    expect(state.insert).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('asks for the free level only', async () => {
    await web(signup());

    expect(state.bot).toHaveBeenCalledTimes(1);
    expect(state.bot).toHaveBeenCalledWith({ advancedOptions: { checkLevel: 'basic' } });
  });

  it('lets a person through when the check itself cannot run', async () => {
    state.bot.mockRejectedValue(new Error('verification service unreachable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await web(signup());

    expect(response.status).toBe(200);
    expect(state.insert).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('never runs for a route the browser was not told to protect', async () => {
    state.bot.mockResolvedValue({ isBot: true, isHuman: false, isVerifiedBot: false, bypassed: false });

    expect(await failsBotCheck('/api/auth/forgot-password' as BotProtectedPath)).toBe(false);
    expect(state.bot).not.toHaveBeenCalled();
  });

  it('protects only forms that our web pages alone send', () => {
    // The driver app posts to /api/auth/forgot-password and the customer app
    // to /api/mobile/*; neither can pass a browser check.
    expect(BOT_PROTECTED_ROUTES).toEqual([{ path: '/api/auth/register', method: 'POST' }]);
    expect(BOT_CHECK_LEVEL).toBe('basic');
  });
});

describe('app registration', () => {
  it('refuses a machine-made name', async () => {
    const response = await mobileRegister(request(signup({ name: 'qLmXbTrVwaZk' })));

    expect(response.status).toBe(400);
    expect(state.insert).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('is not put through the browser check, which an app cannot pass', async () => {
    state.bot.mockResolvedValue({ isBot: true, isHuman: false, isVerifiedBot: false, bypassed: false });

    const response = await mobileRegister(request(signup()));

    expect(state.bot).not.toHaveBeenCalled();
    expect(response.status).not.toBe(403);
  });
});

describe('app password reset', () => {
  const answerFor = async (role: string | null) => {
    state.user = role ? { id: 'user', email: 'sam@isolated.invalid', name: 'Sam', role } : null;
    const response = await mobileForgot(request({ email: 'sam@isolated.invalid' }));
    return { status: response.status, body: await response.json() };
  };

  it('sends the link to a customer address', async () => {
    const answer = await answerFor('customer');

    expect(answer.status).toBe(200);
    expect(state.reset).toHaveBeenCalledWith(state.user);
    expect(state.notice).not.toHaveBeenCalled();
  });

  // The app cannot sign staff in, so a link only changed a password that
  // still failed there.
  it.each(['admin', 'driver'])('tells a %s address why, and sends no link', async (role) => {
    const answer = await answerFor(role);

    expect(state.notice).toHaveBeenCalledWith(state.user);
    expect(state.reset).not.toHaveBeenCalled();
    // The answer cannot tell who is staff.
    expect(answer).toEqual(await answerFor('customer'));
    expect(answer).toEqual(await answerFor(null));
  });

  it('gives the same answer and sends nothing for an unknown address', async () => {
    const response = await mobileForgot(request({ email: 'nobody@isolated.invalid' }));

    expect(await response.json()).toMatchObject({ success: true });
    expect(state.reset).not.toHaveBeenCalled();
  });
});
