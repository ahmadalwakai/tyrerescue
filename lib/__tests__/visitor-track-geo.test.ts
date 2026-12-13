import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@/lib/db', () => ({
  db: new Proxy({}, { get: (_target, property) => (state.db as Record<PropertyKey, unknown>)[property] }),
}));

import { POST } from '@/app/api/visitors/track/route';
import { visitorGeoFromHeaders } from '@/lib/analytics/visitor-geo';

const pg = new PGlite();

// Any network call from the route is a privacy leak, so every test below runs
// with a fetch that refuses to work and is checked afterwards.
const fetcher = vi.fn(async () => {
  throw new Error('Visitor tracking must never call an outside service.');
});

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
  `);
}, 30_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(() => {
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  expect(fetcher).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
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

  it.each(['GBR', 'G', '12', 'G1', 'United Kingdom', '<b>', 'ß'])('ignores the malformed country %s', (sent) => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-country': sent })).country).toBeNull();
  });

  it('never throws on a city that is not valid percent-encoding', () => {
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': 'Glasgow%E0%A4%A' })).city).toBe('Glasgow%E0%A4%A');
    expect(visitorGeoFromHeaders(new Headers({ 'x-vercel-ip-city': '100%' })).city).toBe('100%');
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
