// All data lives in disposable PostgreSQL; no real accounts, photos or email.
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { and, eq } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({ db: null as unknown as PgliteDatabase<typeof schema>,
  actor: null as null | { user: { id: string; role: string } }, paid: true, blocked: false, failDb: false,
  invoice: vi.fn(async () => 'synthetic-invoice-proof') }));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get: (_, key) => {
  if (state.failDb) throw new Error('Synthetic database failure');
  return Reflect.get(state.db, key);
} }) }));
vi.mock('@/lib/auth', () => ({ authMobile: async () => state.actor }));
vi.mock('@/app/api/mobile/customer/_lib', () => ({ signCustomerInvoiceToken: state.invoice }));
vi.mock('@/lib/payments/payment-summary', () => ({ getBookingPaymentSummary: async () => ({}), isPaymentFullySettledForInvoice: () => state.paid }));
vi.mock('@/lib/security', () => ({ checkRateLimit: async () => ({ ok: !state.blocked, retryAfterSeconds: 37 }),
  getClientIp: () => 'synthetic', rateLimitedResponse: () => new Response(null, { status: 429, headers: { 'Retry-After': '37' } }) }));

import { GET, POST } from '@/app/api/mobile/customer/bookings/[ref]/service-report/route';
import { signCustomerBookingAccessToken } from '../customer-booking-access';
import { saveCustomerServiceFeedback } from '../customer-service-report';

const pg = new PGlite();
const id = (prefix: number, suffix = 1) => `${String(prefix).padStart(8, '0')}-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const owner = id(1), bookingId = id(2), otherBooking = id(2, 2), conversation = id(3), tyre = id(4);
const started = new Date('2026-10-31T10:00:00Z'), completed = new Date('2026-10-31T10:30:00Z');
const context = (ref = 'SYNTHETIC-A') => ({ params: Promise.resolve({ ref }) });
const request = (body?: unknown, headers: Record<string, string> = {}) => new Request('https://isolated.invalid/api/mobile/customer/bookings/SYNTHETIC-A/service-report', {
  method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const migration = fs.readFileSync(path.resolve('drizzle/migrations/0038_customer_service_feedback.sql'), 'utf8');

beforeAll(async () => {
  const dialect = new PgDialect();
  for (const table of [schema.bookings, schema.bookingTyres, schema.tyreProducts, schema.bookingStatusHistory,
    schema.bookingConversations, schema.bookingMessages, schema.messageAttachments]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map(column => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  await pg.exec(migration);
  state.db = drizzle(pg, { schema });
  vi.stubEnv('CUSTOMER_BOOKING_ACCESS_SECRET', 'isolated-service-report-secret-at-least-32-characters');
}, 30_000);

beforeEach(async () => {
  state.actor = { user: { id: owner, role: 'customer' } }; state.paid = true; state.blocked = false; state.failDb = false;
  state.invoice.mockClear();
  await pg.exec('TRUNCATE customer_service_feedback, message_attachments, booking_messages, booking_conversations, booking_status_history, booking_tyres, tyre_products, bookings CASCADE;');
  const base = { bookingType: 'emergency', serviceType: 'tyre_replacement', status: 'completed', addressLine: 'Synthetic address', lat: '55', lng: '-4',
    customerName: 'Synthetic Owner', customerEmail: 'owner@isolated.invalid', customerPhone: '07000000000', priceSnapshot: { internalSecret: 'do-not-expose' },
    notes: 'private dispatch note', subtotal: '100', vatAmount: '20', totalAmount: '120', vehicleReg: 'AB12 CDE', vehicleMake: 'Synthetic', vehicleModel: 'Car',
    tyreSizeDisplay: '205/55R16', quantity: 2, inProgressAt: started, completedAt: completed,
    tyrePhotoUrl: 'https://isolated.invalid/pre-service.jpg' };
  await state.db.insert(schema.bookings).values([{ ...base, id: bookingId, refNumber: 'SYNTHETIC-A', userId: owner },
    { ...base, id: otherBooking, refNumber: 'SYNTHETIC-B', userId: id(1, 2) }]);
  await state.db.insert(schema.tyreProducts).values({ id: tyre, brand: 'SyntheticBrand', pattern: 'Model', width: 205, aspect: 55, rim: 16,
    sizeDisplay: '205/55R16', season: 'allseason', slug: 'synthetic' });
  await state.db.insert(schema.bookingTyres).values({ bookingId, tyreId: tyre, quantity: 2, unitPrice: '50', service: 'fit' });
  await state.db.insert(schema.bookingConversations).values([
    { id: conversation, bookingId, channel: 'customer_driver' },
    { id: id(3, 2), bookingId, channel: 'admin_driver' },
    { id: id(3, 3), bookingId: otherBooking, channel: 'customer_driver' },
  ]);
});
afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });

async function photo(number: number, overrides: { conversationId?: string; role?: string; at?: Date; type?: string;
  url?: string; mime?: string; deleted?: boolean } = {}) {
  await state.db.insert(schema.bookingMessages).values({ id: id(5, number), conversationId: overrides.conversationId ?? conversation,
    senderId: id(1, 3), senderRole: overrides.role ?? 'driver', messageType: overrides.type ?? 'image', createdAt: overrides.at ?? completed });
  await state.db.insert(schema.messageAttachments).values({ id: id(6, number), messageId: id(5, number), fileSize: 10,
    url: overrides.url ?? `https://isolated.invalid/service-${number}.jpg`, mimeType: overrides.mime ?? 'image/jpeg',
    deletedAt: overrides.deleted ? completed : null });
}

describe('customer completed-service report', () => {
  it('projects recorded service/tyre details without dispatch notes, contact details, or raw price data', async () => {
    const response = await GET(request(), context(' synthetic-a '));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const report = await response.json();
    expect(report).toMatchObject({ bookingId, refNumber: 'SYNTHETIC-A', status: 'completed', serviceType: 'tyre_replacement',
      completedAt: completed.toISOString(), vehicle: { registration: 'AB12 CDE', make: 'Synthetic', model: 'Car' },
      tyres: [{ description: '205/55R16 - SyntheticBrand Model x2', quantity: 2 }], photos: [], invoiceDownloadToken: 'synthetic-invoice-proof', feedback: null });
    expect(JSON.stringify(report)).not.toMatch(/private dispatch|do-not-expose|owner@|07000000000|pre-service/);
    expect(state.invoice).toHaveBeenCalledExactlyOnceWith({ bookingId, refNumber: 'SYNTHETIC-A', email: 'owner@isolated.invalid' });
  });

  it('accepts exact booking proof for a guest, while rejecting other owners, staff and tracking-only links', async () => {
    state.actor = null;
    const proof = await signCustomerBookingAccessToken({ bookingId, refNumber: 'SYNTHETIC-A' });
    expect((await GET(request(undefined, { 'X-Booking-Access': proof }), context())).status).toBe(200);
    expect((await POST(request({ rating: 5 }, { 'X-Booking-Access': proof }), context())).status).toBe(200);
    const rejectedHeaders: Record<string, string>[] = [{}, { 'X-Tracking-Token': proof },
      { 'X-Booking-Access': await signCustomerBookingAccessToken({ bookingId: otherBooking, refNumber: 'SYNTHETIC-B' }) }];
    for (const headers of rejectedHeaders) {
      expect((await GET(request(undefined, headers), context())).status).toBe(403);
      expect((await POST(request({ rating: 1 }, headers), context())).status).toBe(403);
    }
    for (const actor of [{ id: id(1, 2), role: 'customer' }, { id: owner, role: 'admin' }]) {
      state.actor = { user: actor };
      expect((await GET(request(), context())).status).toBe(403);
    }
    expect((await GET(request(), context('MISSING'))).status).toBe(403);
  });

  it.each(['paid', 'en_route', 'in_progress', 'cancelled', 'refunded'])('does not publish a completion report or accept a rating for %s', async status => {
    await state.db.update(schema.bookings).set({ status }).where(eq(schema.bookings.id, bookingId));
    expect((await GET(request(), context())).status).toBe(409);
    expect((await POST(request({ rating: 5 }), context())).status).toBe(409);
    expect(state.invoice).not.toHaveBeenCalled();
    expect(await saveCustomerServiceFeedback(bookingId, { rating: 5, comment: '' })).toBeNull();
  });

  it('shows only undeleted image attachments shared by a driver in this customer thread during service', async () => {
    await photo(1);
    await photo(2, { conversationId: id(3, 2) }); // private staff thread
    await photo(3, { conversationId: id(3, 3) }); // another booking
    await photo(4, { role: 'customer' });
    await photo(5, { at: new Date(started.getTime() - 1) });
    await photo(6, { deleted: true });
    await photo(7, { type: 'admin_note' });
    await photo(8, { mime: 'audio/m4a' });
    await photo(9, { url: 'javascript:alert(1)' });
    await photo(10, { url: 'https://username:password@isolated.invalid/photo.jpg' });
    const report = await (await GET(request(), context())).json();
    expect(report.photos).toEqual([{ id: id(6, 1), url: 'https://isolated.invalid/service-1.jpg' }]);
  });

  it('uses recorded completion history when available and never invents a completion time or service photo', async () => {
    await state.db.update(schema.bookings).set({ completedAt: null, inProgressAt: null }).where(eq(schema.bookings.id, bookingId));
    await photo(1);
    const empty = await (await GET(request(), context())).json();
    expect(empty.completedAt).toBeNull(); expect(empty.photos).toEqual([]);
    await state.db.insert(schema.bookingStatusHistory).values({ bookingId, toStatus: 'completed', createdAt: completed, note: 'private completion note' });
    const report = await (await GET(request(), context())).json();
    expect(report.completedAt).toBe(completed.toISOString()); expect(report.photos).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain('private completion note');
  });

  it('withholds invoice access until payment evidence is fully settled', async () => {
    state.paid = false;
    expect((await (await GET(request(), context())).json()).invoiceDownloadToken).toBeNull();
    expect(state.invoice).not.toHaveBeenCalled();
  });

  it('saves one private rating, makes replay idempotent, and updates it without creating another record', async () => {
    const first = await (await POST(request({ rating: 4, comment: '  Helpful service  ' }), context())).json();
    expect(first).toMatchObject({ success: true, feedback: { rating: 4, comment: 'Helpful service' } });
    const replay = await (await POST(request({ rating: 4, comment: 'Helpful service' }), context())).json();
    expect(replay).toEqual(first);
    const changed = await (await POST(request({ rating: 5, comment: 'Updated feedback' }), context())).json();
    expect(changed.feedback).toMatchObject({ rating: 5, comment: 'Updated feedback' });
    expect(await state.db.select().from(schema.customerServiceFeedback)).toHaveLength(1);
    const report = await (await GET(request(), context())).json();
    expect(report.feedback).toEqual(changed.feedback);
    state.actor = { user: { id: id(1, 2), role: 'customer' } };
    expect((await GET(request(), context())).status).toBe(403);
  });

  it.each([{ rating: 0 }, { rating: 6 }, { rating: 2.5 }, { rating: '5' }, { comment: 'Missing rating' },
    { rating: 5, comment: 'x'.repeat(1001) }, { rating: 5, bookingId: otherBooking }, { rating: 5, comment: null }])('rejects invalid or overreaching feedback %#', async body => {
    expect((await POST(request(body), context())).status).toBe(400);
    expect(await state.db.select().from(schema.customerServiceFeedback)).toEqual([]);
  });

  it('preserves the feedback when rate-limited and returns the retry interval without caching', async () => {
    await POST(request({ rating: 4 }), context()); state.blocked = true;
    const response = await POST(request({ rating: 1 }), context());
    expect(response.status).toBe(429); expect(response.headers.get('retry-after')).toBe('37');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect((await state.db.select().from(schema.customerServiceFeedback))[0].rating).toBe(4);
  });

  it('reports database failures as retryable without a false saved confirmation', async () => {
    state.failDb = true;
    expect((await GET(request(), context())).status).toBe(503);
    expect((await POST(request({ rating: 5 }), context())).status).toBe(503);
  });

  it('has a repeatable migration and enforces rating bounds and booking uniqueness in PostgreSQL', async () => {
    await pg.exec(migration);
    await expect(state.db.insert(schema.customerServiceFeedback).values({ bookingId, rating: 0 })).rejects.toThrow();
    await state.db.insert(schema.customerServiceFeedback).values({ bookingId, rating: 5 });
    await expect(state.db.insert(schema.customerServiceFeedback).values({ bookingId, rating: 4 })).rejects.toThrow();
    expect(await state.db.select().from(schema.customerServiceFeedback).where(and(eq(schema.customerServiceFeedback.bookingId, bookingId), eq(schema.customerServiceFeedback.rating, 5)))).toHaveLength(1);
  });
});
