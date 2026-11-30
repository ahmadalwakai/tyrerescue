import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  executed: [] as string[],
  consent: false,
}));

vi.mock('@/lib/db', () => ({
  db: {
    execute: async (query: { queryChunks?: unknown[] }) => {
      state.executed.push(JSON.stringify(query));
      return { rows: state.rows };
    },
  },
}));
vi.mock('@/lib/analytics/consent', () => ({ hasMarketingConsent: () => state.consent }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'isolated',
  RATE_LIMITS: { analyticsEvent: {} }, logSecurityRejection: vi.fn(), rateLimitedResponse: vi.fn(),
}));

import { GET as offlineFeed } from '@/app/api/ads/offline-conversions/route';
import { POST as analyticsEvent } from '@/app/api/analytics/event/route';
import { buildOfflineConversionsCsv, formatConversionTime } from '@/lib/google-ads/offline-conversions';
import { generateRefNumber } from '@/lib/utils';
import { getStoredUtm } from '@/lib/hooks/useUtmCapture';

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const feedRequest = (auth?: string) => new Request('https://isolated.invalid/api/ads/offline-conversions', {
  headers: auth ? { authorization: auth } : {},
});

describe('Google Ads offline conversion feed', () => {
  beforeEach(() => {
    state.rows = [];
    vi.stubEnv('ADS_OFFLINE_CONVERSIONS_USER', 'ads-import');
    vi.stubEnv('ADS_OFFLINE_CONVERSIONS_PASSWORD', 'isolated-password-0123456789');
    vi.stubEnv('ADS_OFFLINE_CONVERSION_NAME', 'Booking paid (offline)');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('stays closed until it is configured with a strong password', async () => {
    vi.stubEnv('ADS_OFFLINE_CONVERSIONS_PASSWORD', 'short');
    expect((await offlineFeed(feedRequest(basic('ads-import', 'short')))).status).toBe(503);
  });

  it('requires the configured basic-auth credentials', async () => {
    expect((await offlineFeed(feedRequest())).status).toBe(401);
    expect((await offlineFeed(feedRequest(basic('ads-import', 'wrong-password-0123456789')))).status).toBe(401);
  });

  it('lists only consented, paid Tyre Rescue bookings with a click id', async () => {
    state.rows = [{ ref_number: 'TYR-2026-ABCDEFGH', gclid: 'Cj0KCQiA-isolated_gclid', paid_at: '2026-07-01T09:30:00Z', amount: '89.50' }];
    const res = await offlineFeed(feedRequest(basic('ads-import', 'isolated-password-0123456789')));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    const sql = state.executed.join(' ');
    expect(sql).toContain("b.ad_user_data_consent = 'granted'");
    expect(sql).toContain("b.source_app = 'tyre_rescue'");
    expect(sql).toContain("status = 'succeeded'");
    expect(await res.text()).toBe([
      'Parameters:TimeZone=Europe/London',
      'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency,Order ID,Ad User Data',
      'Cj0KCQiA-isolated_gclid,Booking paid (offline),2026-07-01 10:30:00,89.50,GBP,TYR-2026-ABCDEFGH,Granted',
      '',
    ].join('\r\n'));
  });

  it('writes London local time across the clock change and skips bad rows', () => {
    expect(formatConversionTime(new Date('2026-01-15T09:30:00Z'))).toBe('2026-01-15 09:30:00');
    expect(formatConversionTime(new Date('2026-07-15T09:30:00Z'))).toBe('2026-07-15 10:30:00');
    const csv = buildOfflineConversionsCsv([
      { refNumber: 'R1', gclid: 'bad id!', paidAt: new Date(), amount: 10 },
      { refNumber: 'R2', gclid: 'valid_gclid_value', paidAt: new Date(), amount: 0 },
    ], 'Booking, "quoted"');
    expect(csv.trim().split('\r\n')).toHaveLength(2);
  });
});

describe('booking references', () => {
  it('are long, unambiguous and random', () => {
    const refs = new Set(Array.from({ length: 2000 }, generateRefNumber));
    expect(refs.size).toBe(2000);
    for (const ref of refs) expect(ref).toMatch(/^TYR-\d{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/);
  });
});

describe('stored campaign attribution', () => {
  function memoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
      get length() { return map.size; }, clear: () => map.clear(), key: (i) => [...map.keys()][i] ?? null,
      getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); },
    };
  }
  beforeEach(() => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('sessionStorage', memoryStorage());
    vi.stubGlobal('localStorage', memoryStorage());
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('falls back to a consented touch from an earlier visit', () => {
    localStorage.setItem('tr_utm', JSON.stringify({ gclid: 'earlier', captured_at: new Date().toISOString() }));
    expect(getStoredUtm()?.gclid).toBe('earlier');
  });

  it('prefers this tab and drops touches older than 90 days', () => {
    localStorage.setItem('tr_utm', JSON.stringify({ gclid: 'stale', captured_at: new Date(Date.now() - 91 * 864e5).toISOString() }));
    expect(getStoredUtm()).toBeNull();
    expect(localStorage.getItem('tr_utm')).toBeNull();
    sessionStorage.setItem('tr_utm', JSON.stringify({ gclid: 'this-tab', captured_at: new Date().toISOString() }));
    localStorage.setItem('tr_utm', JSON.stringify({ gclid: 'earlier', captured_at: new Date().toISOString() }));
    expect(getStoredUtm()?.gclid).toBe('this-tab');
  });
});

describe('anonymous booking funnel counter', () => {
  beforeEach(() => { state.executed = []; });
  const post = (body: unknown) => analyticsEvent(new Request('https://isolated.invalid/api/analytics/event', {
    method: 'POST', body: JSON.stringify(body),
  }));

  it('counts a known step without storing session or visitor data', async () => {
    const res = await post({ event: 'booking_step', sessionId: 'session-isolated', metadata: { step: 'pricing', event: 'error', bookingType: 'emergency' } });
    expect(res.status).toBe(200);
    const sql = state.executed.join(' ');
    expect(sql).toContain('booking_funnel_daily');
    expect(sql).not.toContain('session-isolated');
  });

  it('ignores steps and events outside the whitelist', async () => {
    await post({ event: 'booking_step', sessionId: 's', metadata: { step: "pricing'; drop table x", event: 'view' } });
    await post({ event: 'booking_step', sessionId: 's', metadata: { step: 'pricing', event: 'click' } });
    expect(state.executed).toHaveLength(0);
  });
});
