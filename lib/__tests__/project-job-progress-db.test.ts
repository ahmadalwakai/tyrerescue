import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof drizzle> }));
vi.mock('@/lib/db', async () => ({
  ...(await vi.importActual<typeof import('../db/schema')>('../db/schema')),
  db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }),
}));
vi.mock('@/lib/customer-booking-access', () => ({
  signCustomerBookingAccessToken: async (input: { refNumber: string }) => `token-for-${input.refNumber}`,
}));

import { loadProjectJobProgress } from '../integrations/project-job-progress';
import { getProjectSource } from '../integrations/project-sources';
import { GET } from '../../app/api/integrations/projects/jobs/[ref]/progress/route';

const bookingId = '20000000-0000-4000-8000-000000000001';
const otherBookingId = '20000000-0000-4000-8000-000000000002';
const driverUserId = '10000000-0000-4000-8000-000000000001';
const driverId = '30000000-0000-4000-8000-000000000001';
let pg: PGlite;

function source(app: string) {
  const found = getProjectSource(app);
  if (!found) throw new Error(`unknown source ${app}`);
  return found;
}

async function addBooking(id: string, ref: string, sourceApp: string, externalRef: string, overrides: Record<string, unknown> = {}) {
  const row = {
    status: 'awaiting_payment',
    booking_type: 'emergency',
    price_snapshot: JSON.stringify({ mode: 'emergency_mobile' }),
    has_pre_order_items: false,
    driver_id: null,
    scheduled_at: null,
    ...overrides,
  };
  await pg.query(
    `INSERT INTO bookings (id, ref_number, source_app, external_reference, status, booking_type, service_type, price_snapshot,
       scheduled_at, address_line, lat, lng, quantity, tyre_size_display, total_amount, has_pre_order_items, driver_id,
       created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'fit',$7,$8,'1 Test Street, Glasgow',55.860000,-4.250000,2,'205/55R16',196.00,$9,$10,
       '2026-12-01T10:00:00Z','2026-12-01T10:00:00Z')`,
    [id, ref, sourceApp, externalRef, row.status, row.booking_type, row.price_snapshot, row.scheduled_at, row.has_pre_order_items, row.driver_id],
  );
}

beforeAll(async () => {
  pg = new PGlite();
  state.db = drizzle(pg);
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE drivers (id uuid PRIMARY KEY, user_id uuid, current_lat numeric(9,6), current_lng numeric(9,6), location_at timestamptz);
    CREATE TABLE bookings (
      id uuid PRIMARY KEY, ref_number varchar(20) UNIQUE NOT NULL, source_app varchar(60) NOT NULL, external_reference varchar(120),
      status text NOT NULL, booking_type text NOT NULL, service_type text NOT NULL, price_snapshot jsonb NOT NULL,
      scheduled_at timestamptz, address_line text NOT NULL, lat numeric(9,6) NOT NULL, lng numeric(9,6) NOT NULL,
      quantity integer NOT NULL, tyre_size_display varchar(20), total_amount numeric(10,2) NOT NULL, has_pre_order_items boolean,
      driver_id uuid, assigned_at timestamptz, accepted_at timestamptz, en_route_at timestamptz, arrived_at timestamptz,
      in_progress_at timestamptz, completed_at timestamptz, created_at timestamptz, updated_at timestamptz);
    CREATE TABLE payment_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, event_type text NOT NULL, created_at timestamptz);
    CREATE TABLE inventory_movements (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, movement_type text, created_at timestamptz);
    CREATE TABLE notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, type varchar(50) NOT NULL, status text, sent_at timestamptz);
    CREATE TABLE booking_status_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid, from_status text, to_status text NOT NULL, created_at timestamptz);
    INSERT INTO users VALUES ('${driverUserId}', 'Jamie Driver');
    INSERT INTO drivers VALUES ('${driverId}', '${driverUserId}', 55.870000, -4.260000, '2026-12-01T10:20:00Z');`);
}, 30_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec('TRUNCATE bookings, payment_events, inventory_movements, notifications, booking_status_history');
});

describe('project job progress on disposable PostgreSQL', () => {
  it('reports no progress facts for an unpaid booking', async () => {
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1');

    const result = await loadProjectJobProgress(source('kerbside_tyres'), 'TYR-2026-AAAA0001');

    expect(result).toMatchObject({
      refNumber: 'TYR-2026-AAAA0001',
      status: 'awaiting_payment',
      fittingLocation: 'mobile',
      quantity: 2,
      totalAmount: '196.00',
      hasPreOrderItems: false,
      driver: null,
      progress: { paymentConfirmedAt: null, stockCommittedAt: null, confirmationSentAt: null },
      customerAccessToken: 'token-for-TYR-2026-AAAA0001',
    });
  });

  it('reports each fact only once its row exists', async () => {
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1', { status: 'paid' });
    await pg.exec(`
      INSERT INTO payment_events (booking_id, event_type, created_at) VALUES
        ('${bookingId}', 'link_created', '2026-12-01T10:00:05Z'),
        ('${bookingId}', 'payment_succeeded', '2026-12-01T10:01:00Z');
      INSERT INTO inventory_movements (booking_id, movement_type, created_at) VALUES
        ('${bookingId}', 'reserve', '2026-12-01T09:59:00Z'),
        ('${bookingId}', 'sale', '2026-12-01T10:01:02Z');
      INSERT INTO notifications (booking_id, type, status, sent_at) VALUES
        ('${bookingId}', 'booking-confirmed', 'pending', NULL),
        ('${bookingId}', 'payment-receipt', 'sent', '2026-12-01T10:01:03Z');
      INSERT INTO booking_status_history (booking_id, from_status, to_status, created_at) VALUES
        ('${bookingId}', NULL, 'awaiting_payment', '2026-12-01T10:00:00Z'),
        ('${bookingId}', 'awaiting_payment', 'awaiting_payment', '2026-12-01T10:00:01Z'),
        ('${bookingId}', 'awaiting_payment', 'paid', '2026-12-01T10:01:00Z');`);

    const result = await loadProjectJobProgress(source('kerbside_tyres'), 'KB-1');

    expect(result?.progress).toEqual({
      paymentConfirmedAt: '2026-12-01T10:01:00.000Z',
      stockCommittedAt: '2026-12-01T10:01:02.000Z',
      // The confirmation is still pending, so it is not reported as sent.
      confirmationSentAt: null,
    });
    expect(result?.statusHistory).toEqual([
      { fromStatus: null, toStatus: 'awaiting_payment', at: '2026-12-01T10:00:00.000Z' },
      { fromStatus: 'awaiting_payment', toStatus: 'paid', at: '2026-12-01T10:01:00.000Z' },
    ]);

    await pg.exec(`UPDATE notifications SET status = 'sent', sent_at = '2026-12-01T10:01:04Z' WHERE type = 'booking-confirmed'`);
    const after = await loadProjectJobProgress(source('kerbside_tyres'), 'KB-1');
    expect(after?.progress.confirmationSentAt).toBe('2026-12-01T10:01:04.000Z');
  });

  it('exposes only the first name and position of an assigned driver', async () => {
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1', { status: 'en_route', driver_id: driverId });

    const result = await loadProjectJobProgress(source('kerbside_tyres'), 'KB-1');

    expect(result?.driver).toEqual({
      firstName: 'Jamie',
      lat: '55.870000',
      lng: '-4.260000',
      locationAt: '2026-12-01T10:20:00.000Z',
    });
    expect(JSON.stringify(result)).not.toContain('Driver');
  });

  it('reads the garage fitting location from the price snapshot', async () => {
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1', {
      booking_type: 'scheduled',
      scheduled_at: '2026-12-03T10:00:00Z',
      price_snapshot: JSON.stringify({ mode: 'scheduled_shop' }),
      has_pre_order_items: true,
    });

    const result = await loadProjectJobProgress(source('kerbside_tyres'), 'KB-1');

    expect(result).toMatchObject({
      fittingLocation: 'shop',
      scheduledAt: '2026-12-03T10:00:00.000Z',
      hasPreOrderItems: true,
    });
  });

  it('never returns another project\'s booking', async () => {
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1');
    await addBooking(otherBookingId, 'TYR-2026-BBBB0002', 'edinburgh_tyre_fitting', 'ETF-1');

    expect(await loadProjectJobProgress(source('kerbside_tyres'), 'TYR-2026-BBBB0002')).toBeNull();
    expect(await loadProjectJobProgress(source('kerbside_tyres'), 'ETF-1')).toBeNull();
    expect(await loadProjectJobProgress(source('edinburgh_tyre_fitting'), 'KB-1')).toBeNull();
  });
});

describe('GET /api/integrations/projects/jobs/[ref]/progress', () => {
  const url = 'https://www.tyrerescue.uk/api/integrations/projects/jobs/KB-1/progress?sourceApp=kerbside_tyres';
  const params = { params: Promise.resolve({ ref: 'KB-1' }) };

  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects a request without the project key', async () => {
    vi.stubEnv('KERBSIDE_TYRES_INTEGRATION_SECRET', 'kerbside-secret-value');
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1');

    const response = await GET(new Request(url), params);

    expect(response.status).toBe(401);
  });

  it('rejects another project\'s key', async () => {
    vi.stubEnv('KERBSIDE_TYRES_INTEGRATION_SECRET', 'kerbside-secret-value');
    vi.stubEnv('EDINBURGH_TYRE_FITTING_INTEGRATION_SECRET', 'edinburgh-secret-value');
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1');

    const response = await GET(new Request(url, { headers: { 'x-integration-key': 'edinburgh-secret-value' } }), params);

    expect(response.status).toBe(401);
  });

  it('returns the job and 404 for an unknown reference', async () => {
    vi.stubEnv('KERBSIDE_TYRES_INTEGRATION_SECRET', 'kerbside-secret-value');
    await addBooking(bookingId, 'TYR-2026-AAAA0001', 'kerbside_tyres', 'KB-1');
    const headers = { 'x-integration-key': 'kerbside-secret-value' };

    const found = await GET(new Request(url, { headers }), params);
    expect(found.status).toBe(200);
    expect(found.headers.get('cache-control')).toBe('private, no-store');
    expect(await found.json()).toMatchObject({ refNumber: 'TYR-2026-AAAA0001', sourceApp: 'kerbside_tyres' });

    const missing = await GET(new Request(url.replace('KB-1', 'KB-404'), { headers }), {
      params: Promise.resolve({ ref: 'KB-404' }),
    });
    expect(missing.status).toBe(404);
  });
});
