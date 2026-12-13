import { readFileSync } from 'node:fs';
import net from 'node:net';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@/lib/db', () => ({
  db: new Proxy({}, { get: (_target, property) => (state.db as Record<PropertyKey, unknown>)[property] }),
}));

// The staff screens that read the stored location sit behind an admin sign-in.
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({ user: { id: 'admin-1', role: 'admin' } }) }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({
  getMobileAdminUser: async () => ({ id: 'admin-1', role: 'admin' }),
  unauthorizedResponse: () => new Response(null, { status: 401 }),
}));

import { POST } from '@/app/api/visitors/track/route';
import { GET as adminVisitors } from '@/app/api/admin/visitors/route';
import { GET as mobileAdminVisitors } from '@/app/api/mobile/admin/visitors/route';
import { getLocationDemandHeatmapData } from '@/lib/ai/admin-agent/ops-tools';
import { visitorGeoFromHeaders } from '@/lib/analytics/visitor-geo';

const pg = new PGlite();

// Any network call from the route is a privacy leak, so every test below runs
// with a fetch that refuses to work. Underneath it, opening a connection is
// refused too, which covers any other client (http, https, a websocket). Both
// are checked after each test.
const fetcher = vi.fn(async () => {
  throw new Error('Visitor tracking must never call an outside service.');
});
const refuseConnection = () => {
  throw new Error('Visitor tracking must never open a network connection.');
};

let visitorNumber = 0;

/** A new session on a new public address, so the per-address rate limit never spans tests. */
function newVisitor() {
  visitorNumber += 1;
  return { sessionId: `session-${visitorNumber}`, ip: `203.0.113.${visitorNumber}` };
}

function track(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest('https://example.test/api/visitors/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query(text, params)).rows as T[];
}

async function storedVisitor(sessionId: string) {
  const [row] = await rows<{ id: string; city: string | null; country: string | null; ip_hash: string | null }>(
    'SELECT id, city, country, ip_hash FROM site_visitors WHERE session_id = $1',
    [sessionId],
  );
  return row;
}

beforeAll(async () => {
  state.db = drizzle(pg);
  // Same columns, NOT NULLs and defaults as production (migrations 0002, 0003, 0024).
  await pg.exec(`
    CREATE TABLE "site_visitors" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "session_id" varchar(64) NOT NULL,
      "ip_hash" varchar(64),
      "city" varchar(100),
      "country" varchar(50) DEFAULT 'UK',
      "device" varchar(20),
      "browser" varchar(50),
      "referrer" varchar(255),
      "age_group" varchar(10),
      "gender" varchar(20),
      "interests" jsonb,
      "consent_given" boolean DEFAULT false,
      "session_duration" integer DEFAULT 0,
      "is_online" boolean DEFAULT true,
      "last_heartbeat" timestamp with time zone DEFAULT NOW(),
      "created_at" timestamp with time zone DEFAULT NOW(),
      "updated_at" timestamp with time zone DEFAULT NOW(),
      "search_keyword" varchar(500),
      "search_engine" varchar(50),
      "exited_at" timestamp with time zone,
      "visit_count" integer DEFAULT 1,
      "previous_visits" jsonb,
      "source_app" varchar(60) DEFAULT 'tyre_rescue' NOT NULL,
      "source_label" varchar(120) DEFAULT 'Tyre Rescue' NOT NULL,
      CONSTRAINT "site_visitors_session_id_unique" UNIQUE("session_id")
    );
    CREATE TABLE "visitor_page_views" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "visitor_id" uuid NOT NULL REFERENCES "site_visitors"("id"),
      "path" varchar(500) NOT NULL,
      "title" varchar(255),
      "timestamp" timestamp with time zone DEFAULT NOW()
    );
    CREATE TABLE "visitor_clicks" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "visitor_id" uuid NOT NULL REFERENCES "site_visitors"("id"),
      "button_text" varchar(255) NOT NULL,
      "path" varchar(500),
      "timestamp" timestamp with time zone DEFAULT NOW()
    );
    -- Only the two columns the admin assistant's location list reads.
    CREATE TABLE "bookings" (
      "address_line" text,
      "created_at" timestamp with time zone DEFAULT NOW()
    );
  `);
}, 30_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(() => {
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(refuseConnection);
});

afterEach(() => {
  const connect = vi.mocked(net.Socket.prototype.connect);
  try {
    expect(fetcher).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    connect.mockRestore();
  }
});

describe('reading the location the hosting platform sends', () => {
  it('reads the city and turns the country code into a name staff can read', () => {
    const headers = new Headers({ 'x-vercel-ip-city': 'Glasgow', 'x-vercel-ip-country': 'GB' });

    expect(visitorGeoFromHeaders(headers)).toEqual({ city: 'Glasgow', country: 'United Kingdom' });
  });

  it.each([
    ['Newton%20Mearns', 'Newton Mearns'],
    ['K%C3%B8benhavn', 'København'],
    ['St.%20John%27s', "St. John's"],
    ['Edinburgh', 'Edinburgh'],
    ['  East%20Kilbride  ', 'East Kilbride'],
  ])('decodes the city %s -> %s', (sent, stored) => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': sent })).city).toBe(stored);
  });

  it.each([
    ['GB', 'United Kingdom'],
    ['gb', 'United Kingdom'],
    ['IE', 'Ireland'],
    ['US', 'United States'],
    // A well-formed code with no known name is kept as it came.
    ['XX', 'XX'],
  ])('names the country %s -> %s', (sent, stored) => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-country': sent })).country).toBe(stored);
  });

  it('gives nulls when the headers are missing or empty', () => {
    expect(visitorGeoFromHeaders(new Headers())).toEqual({ city: null, country: null });
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': '', 'x-vercel-ip-country': '' }))).toEqual({
      city: null,
      country: null,
    });
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': '%20%20', 'x-vercel-ip-country': '  ' }))).toEqual({
      city: null,
      country: null,
    });
  });

  it.each(['GBR', 'G', '12', 'G1', 'United Kingdom', '<b>', 'ß', 'GB, GB'])('ignores the malformed country %s', (sent) => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-country': sent })).country).toBeNull();
  });

  it('never throws on a city that is not valid percent-encoding', () => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': 'Glasgow%E0%A4%A' })).city).toBeNull();
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': '100%' })).city).toBeNull();
  });

  it.each([
    'Stoke-on-Trent',
    "Bishop's Stortford",
    'Westward Ho!',
    'Dún Laoghaire',
    'Frankfurt (Oder)',
    'Biel/Bienne',
    "'s-Hertogenbosch",
    'L’Aquila',
    '6th of October City',
    '東京',
  ])('keeps the real place name %s', (name) => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': encodeURIComponent(name) })).city).toBe(name);
  });

  // The city header is free text, so only something that reads as a place name is kept.
  it.each([
    '<b>Glasgow</b>',
    'https://example.test/x',
    'someone@example.test',
    'Glasgow; DROP TABLE site_visitors',
    '{"city":"Glasgow"}',
    '=1+1',
    '07123 456789',
    '...',
    'Foo, Glasgow',
  ])('treats %s as an unknown city', (sent) => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': sent })).city).toBeNull();
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': encodeURIComponent(sent) })).city).toBeNull();
  });

  it('does not guess when a location header arrives twice', () => {
    const headers = new Headers();
    for (const [city, country] of [['Foo', 'XX'], ['Glasgow', 'GB']]) {
      headers.append('x-vercel-ip-city', city);
      headers.append('x-vercel-ip-country', country);
    }

    // The two values reach the route joined, as "Foo, Glasgow" and "XX, GB".
    expect(headers.get('x-vercel-ip-city')).toBe('Foo, Glasgow');
    expect(visitorGeoFromHeaders(headers)).toEqual({ city: null, country: null });
  });

  it('drops control characters and fits the value to the database column', () => {
    const { city } = visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': `Glas%00gow%0D%0A${'x'.repeat(300)}` }));

    expect(city).toHaveLength(100);
    expect(city?.startsWith('Glas gow xxx')).toBe(true);
  });
});

describe('recording a visit', () => {
  it('stores the location from the request headers, with the city decoded', async () => {
    const visitor = newVisitor();

    const response = await track(
      { sessionId: visitor.sessionId, path: '/', title: 'Home', device: 'Mobile', browser: 'Safari' },
      { 'x-forwarded-for': visitor.ip, 'x-vercel-ip-city': 'Newton%20Mearns', 'x-vercel-ip-country': 'GB', 'x-vercel-ip-country-region': 'SCT' },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    const stored = await storedVisitor(visitor.sessionId);
    expect(stored).toMatchObject({ city: 'Newton Mearns', country: 'United Kingdom' });
    // The address itself is still only kept as a short hash.
    expect(stored.ip_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(await rows('SELECT path, title FROM visitor_page_views WHERE visitor_id = $1', [stored.id])).toEqual([
      { path: '/', title: 'Home' },
    ]);
  });

  it('stores nulls, without error, when the headers are absent', async () => {
    const visitor = newVisitor();

    const response = await track({ sessionId: visitor.sessionId, path: '/book' }, { 'x-forwarded-for': visitor.ip });

    expect(response.status).toBe(200);
    // Null, not the column default: nothing told us where this visitor is.
    expect(await storedVisitor(visitor.sessionId)).toMatchObject({ city: null, country: null });
  });

  it('stores nulls for a request with no address at all', async () => {
    const visitor = newVisitor();

    expect((await track({ sessionId: visitor.sessionId, path: '/' })).status).toBe(200);

    expect(await storedVisitor(visitor.sessionId)).toMatchObject({ city: null, country: null });
  });

  it('still records the visit when the location headers hold junk', async () => {
    const visitor = newVisitor();

    const response = await track(
      { sessionId: visitor.sessionId, path: '/' },
      { 'x-forwarded-for': visitor.ip, 'x-vercel-ip-city': `Glas%00gow%0D%0A${'x'.repeat(300)}`, 'x-vercel-ip-country': 'not-a-country' },
    );

    expect(response.status).toBe(200);
    const stored = await storedVisitor(visitor.sessionId);
    expect(stored.city).toHaveLength(100);
    expect(stored.country).toBeNull();
  });

  it('stores an unknown city, and still records the visit, when the city is not a place name', async () => {
    const visitor = newVisitor();

    const response = await track(
      { sessionId: visitor.sessionId, path: '/' },
      { 'x-forwarded-for': visitor.ip, 'x-vercel-ip-city': '%3Cscript%3Ealert(1)%3C%2Fscript%3E', 'x-vercel-ip-country': 'GB' },
    );

    expect(response.status).toBe(200);
    expect(await storedVisitor(visitor.sessionId)).toMatchObject({ city: null, country: 'United Kingdom' });
  });

  it('stores an unknown location, and still records the visit, when the headers arrive twice', async () => {
    const visitor = newVisitor();
    const headers = new Headers({ 'x-forwarded-for': visitor.ip });
    for (const [city, country] of [['Foo', 'XX'], ['Glasgow', 'GB']]) {
      headers.append('x-vercel-ip-city', city);
      headers.append('x-vercel-ip-country', country);
    }

    const response = await track({ sessionId: visitor.sessionId, path: '/' }, Object.fromEntries(headers));

    expect(response.status).toBe(200);
    expect(await storedVisitor(visitor.sessionId)).toMatchObject({ city: null, country: null });
  });

  it('keeps the first location for a session and goes on counting its pages and clicks', async () => {
    const visitor = newVisitor();
    const headers = { 'x-forwarded-for': visitor.ip, 'x-vercel-ip-city': 'Glasgow', 'x-vercel-ip-country': 'GB' };
    await track({ sessionId: visitor.sessionId, path: '/' }, headers);

    const second = await track({ sessionId: visitor.sessionId, path: '/book' }, { ...headers, 'x-vercel-ip-city': 'Paisley' });
    const click = await track({ sessionId: visitor.sessionId, path: '/book', buttonText: 'Book now' }, headers);

    expect([second.status, click.status]).toEqual([200, 200]);
    const stored = await storedVisitor(visitor.sessionId);
    expect(stored).toMatchObject({ city: 'Glasgow', country: 'United Kingdom' });
    expect(await rows('SELECT path FROM visitor_page_views WHERE visitor_id = $1 ORDER BY path', [stored.id])).toEqual([
      { path: '/' },
      { path: '/book' },
    ]);
    expect(await rows('SELECT button_text, path FROM visitor_clicks WHERE visitor_id = $1', [stored.id])).toEqual([
      { button_text: 'Book now', path: '/book' },
    ]);
  });

  it('marks the visitor as gone on an exit event', async () => {
    const visitor = newVisitor();
    const headers = { 'x-forwarded-for': visitor.ip, 'x-vercel-ip-city': 'Glasgow', 'x-vercel-ip-country': 'GB' };
    await track({ sessionId: visitor.sessionId, path: '/' }, headers);

    const response = await track({ sessionId: visitor.sessionId, exiting: true, path: '/' }, headers);

    expect(response.status).toBe(200);
    expect(await rows('SELECT is_online, exited_at IS NOT NULL AS exited FROM site_visitors WHERE session_id = $1', [visitor.sessionId])).toEqual([
      { is_online: false, exited: true },
    ]);
  });

  it('rejects a bad session or path before storing anything', async () => {
    const visitor = newVisitor();
    const headers = { 'x-forwarded-for': visitor.ip, 'x-vercel-ip-city': 'Glasgow', 'x-vercel-ip-country': 'GB' };

    expect((await track({ path: '/' }, headers)).status).toBe(400);
    expect((await track({ sessionId: 'x'.repeat(65), path: '/' }, headers)).status).toBe(400);
    expect((await track({ sessionId: visitor.sessionId }, headers)).status).toBe(400);

    expect(await storedVisitor(visitor.sessionId)).toBeUndefined();
  });

  it('still limits one address to 60 requests a minute', async () => {
    const headers = { 'x-forwarded-for': '198.51.100.200' };

    for (let request = 0; request < 60; request += 1) {
      expect((await track({ sessionId: '' }, headers)).status).toBe(400);
    }

    expect((await track({ sessionId: '' }, headers)).status).toBe(429);
  });
});

describe('showing staff where visitors come from', () => {
  beforeEach(async () => {
    await pg.exec('DELETE FROM visitor_clicks; DELETE FROM visitor_page_views; DELETE FROM site_visitors;');
    // Rows from before the change: the old lookup wrote these words when it found nothing.
    await pg.exec(`
      INSERT INTO site_visitors (session_id, city, country) VALUES
        ('before-1', 'Unknown', 'UK'),
        ('before-2', 'Unknown', 'UK'),
        ('before-3', 'Glasgow', 'United Kingdom');
    `);
    // Rows written now: two visitors with no location, one in Glasgow.
    const locations: Record<string, string>[] = [{}, {}, { 'x-vercel-ip-city': 'Glasgow', 'x-vercel-ip-country': 'GB' }];
    for (const location of locations) {
      const visitor = newVisitor();
      await track({ sessionId: visitor.sessionId, path: '/' }, { 'x-forwarded-for': visitor.ip, ...location });
    }
  });

  it.each([
    ['the web admin', adminVisitors, '/api/admin/visitors'],
    ['the Assisted Chat app', mobileAdminVisitors, '/api/mobile/admin/visitors'],
  ])('gives %s one group for visitors with no known city, old rows and new', async (_reader, GET, path) => {
    const response = await GET(new NextRequest(`https://example.test${path}?period=week`));

    expect(response.status).toBe(200);
    const { stats } = await response.json();
    // Both screens label a null city "Unknown"; two groups would show that tile twice.
    expect(stats.cityBreakdown).toEqual([
      { city: null, count: 4 },
      { city: 'Glasgow', count: 2 },
    ]);
  });

  it('leaves visitors stored without a city out of the place list the admin assistant reads', async () => {
    const result = await getLocationDemandHeatmapData({ days: 7 });

    expect(result.success).toBe(true);
    const { visitorLocations } = result.data as { visitorLocations: { city: string | null; visitorCount: number }[] };
    expect(visitorLocations).toContainEqual({ city: 'Glasgow', visitorCount: 2 });
    // The two new rows with a null city are not listed as a place with no name.
    expect(visitorLocations.filter((place) => !place.city)).toEqual([]);
  });
});

describe('keeping the visitor address inside our own hosting', () => {
  it('makes no network call for any kind of address or event', async () => {
    // The old lookup skipped only local addresses; these are all public ones.
    for (const ip of ['203.0.113.250', '8.8.8.8', '2001:db8::1', '198.51.100.7, 10.0.0.1']) {
      const visitor = newVisitor();
      const headers = { 'x-forwarded-for': ip };

      expect((await track({ sessionId: visitor.sessionId, path: '/' }, headers)).status).toBe(200);
      expect((await track({ sessionId: visitor.sessionId, path: '/book' }, headers)).status).toBe(200);
      expect((await track({ sessionId: visitor.sessionId, path: '/book', buttonText: 'Call' }, headers)).status).toBe(200);
      expect((await track({ sessionId: visitor.sessionId, exiting: true, path: '/book' }, headers)).status).toBe(200);
    }

    expect(fetcher).not.toHaveBeenCalled();
  });

  it('has no network call written into the route or its location helper', () => {
    for (const file of ['app/api/visitors/track/route.ts', 'lib/analytics/visitor-geo.ts']) {
      const source = readFileSync(resolve(file), 'utf8');

      expect(source, file).not.toMatch(/\bfetch\s*\(|ip-api|XMLHttpRequest|from 'node:https?'|from 'https?'/);
    }
  });
});
