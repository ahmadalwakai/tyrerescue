// Disposable PostgreSQL and signed synthetic booking capabilities only.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { NextRequest } from 'next/server';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({ db: null as unknown as PgliteDatabase<typeof schema> }));
vi.mock('@/lib/db', async () => ({ ...await import('../db/schema'), db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) }));
vi.mock('@/lib/auth', () => ({ authMobile: vi.fn() }));
vi.mock('@/lib/chat/queries', () => ({ getOrCreateConversation: vi.fn(), listConversations: vi.fn() }));

import { authMobile } from '../auth';
import { signCustomerBookingAccessToken } from '../customer-booking-access';
import { resolveChatActor } from '../chat/customer-access';
import { getOrCreateConversation } from '../chat/queries';
import { POST as openConversation } from '../../app/api/chat/conversations/route';

const pg = new PGlite();
const customer = '10000000-0000-4000-8000-000000000001';
const otherCustomer = '10000000-0000-4000-8000-000000000002';
const driverUser = '20000000-0000-4000-8000-000000000001';
const driverId = '30000000-0000-4000-8000-000000000001';
const bookingId = '40000000-0000-4000-8000-000000000001';
const otherBookingId = '40000000-0000-4000-8000-000000000002';
const supportConversation = '50000000-0000-4000-8000-000000000001';
const driverConversation = '50000000-0000-4000-8000-000000000002';
const staffConversation = '50000000-0000-4000-8000-000000000003';
const otherConversation = '50000000-0000-4000-8000-000000000004';
let proof: string;

function request(token?: string, body?: unknown) {
  return new NextRequest('https://isolated.invalid/api/chat/conversations', {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Booking-Access': token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  const dialect = new PgDialect();
  for (const table of [schema.users, schema.drivers, schema.bookings, schema.bookingConversations, schema.conversationParticipants]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  state.db = drizzle(pg, { schema });
  vi.stubEnv('CUSTOMER_BOOKING_ACCESS_SECRET', 'isolated-customer-driver-access-secret-32-characters');
  await state.db.insert(schema.users).values([
    { id: customer, name: 'Owner', email: 'owner@isolated.invalid', role: 'customer' },
    { id: otherCustomer, name: 'Other', email: 'other@isolated.invalid', role: 'customer' },
    { id: driverUser, name: 'Driver', email: 'driver@isolated.invalid', role: 'driver' },
  ]);
  await state.db.insert(schema.drivers).values({ id: driverId, userId: driverUser });
  const booking = { userId: customer, driverId, bookingType: 'emergency', serviceType: 'tyre_replacement', status: 'pending',
    addressLine: 'Synthetic address', lat: '55', lng: '-4', customerName: 'Owner', customerEmail: 'owner@isolated.invalid',
    customerPhone: '000000000', priceSnapshot: {}, subtotal: '100', vatAmount: '20', totalAmount: '120' };
  await state.db.insert(schema.bookings).values([{ ...booking, id: bookingId, refNumber: 'BOOKING-A' },
    { ...booking, id: otherBookingId, refNumber: 'BOOKING-B', userId: otherCustomer }]);
  await state.db.insert(schema.bookingConversations).values([
    { id: supportConversation, bookingId, channel: 'customer_admin' },
    { id: driverConversation, bookingId, channel: 'customer_driver' },
    { id: staffConversation, bookingId, channel: 'admin_driver' },
    { id: otherConversation, bookingId: otherBookingId, channel: 'customer_driver' },
  ]);
  proof = await signCustomerBookingAccessToken({ bookingId, refNumber: 'BOOKING-A' });
}, 30_000);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authMobile).mockResolvedValue(null);
  vi.mocked(getOrCreateConversation).mockResolvedValue(driverConversation);
});
afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });

describe('customer access to driver conversations', () => {
  it('accepts the exact booking proof for support and driver messages, never staff or another booking', async () => {
    for (const id of [supportConversation, driverConversation]) {
      expect(await resolveChatActor(request(proof), id)).toMatchObject({ id: null, role: 'customer' });
    }
    for (const id of [staffConversation, otherConversation]) expect(await resolveChatActor(request(proof), id)).toBeNull();
    expect(await resolveChatActor(request(), driverConversation)).toBeNull();
    expect(await resolveChatActor(request(`${proof}invalid`), driverConversation)).toBeNull();
  });

  it('allows the signed-in booking owner to read driver chat, rejecting other customers and staff chat', async () => {
    vi.mocked(authMobile).mockResolvedValue({ user: { id: customer, role: 'customer', name: 'Owner', email: 'owner@isolated.invalid' } });
    expect(await resolveChatActor(request(), driverConversation)).toMatchObject({ id: customer, role: 'customer' });
    expect(await resolveChatActor(request(), staffConversation)).toBeNull();
    expect(await resolveChatActor(request(), otherConversation)).toBeNull();
  });

  it('opens a guest driver thread using only its booking proof and server-selected assigned driver', async () => {
    const response = await openConversation(request(proof, { bookingId, channel: 'customer_driver' }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ conversationId: driverConversation });
    expect(getOrCreateConversation).toHaveBeenCalledWith(bookingId, 'customer_driver', null, 'customer', { targetDriverUserId: driverUser });
  });

  it('rejects proof reuse for another booking, staff-channel escalation and driver selection by a guest', async () => {
    for (const body of [
      { bookingId: otherBookingId, channel: 'customer_driver' },
      { bookingId, channel: 'admin_driver' },
      { bookingId, channel: 'customer_driver', driverId },
    ]) expect((await openConversation(request(proof, body))).status).toBe(403);
    expect((await openConversation(request(undefined, { bookingId, channel: 'customer_driver' }))).status).toBe(403);
    expect(getOrCreateConversation).not.toHaveBeenCalled();
  });
});
