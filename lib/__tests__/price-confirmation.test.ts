import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@/lib/db/schema';

// The store's statements run against real PostgreSQL: they read and write the
// quote's JSON in SQL, so a mocked database would not show whether they work.
const state = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof drizzle> }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({
  db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }),
}));
const push = vi.hoisted(() => vi.fn(async () => ({ accepted: 1, failed: 0, unavailable: false })));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPush: push }));

import {
  adjustmentForTotal,
  confirmationAdjustmentToUndo,
  pageOpen,
  priceConfirmPush,
  priceDeclined,
  priceReadySms,
  proposalOverdue,
  proposalTyreLabels,
  proposalStale,
  readPriceProposal,
  withPriceProposal,
  withoutPriceProposal,
} from '@/lib/location-share/price-confirmation';
import {
  adminPriceConfirmationReady,
  forgetPriceConfirmationReady,
  listPendingPriceConfirmations,
  markCustomerPageSeen,
  remindPendingPriceConfirmations,
} from '@/lib/location-share/price-confirmation-store';

const NOW = new Date('2026-12-15T20:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const admin = '10000000-0000-4000-8000-000000000001';
const line = { id: 'tyre-1', productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P', sizeDisplay: '235/65/R16C', requestedSize: '235/65/R16C', normalizedSize: '235/65/R16C', quantity: 2, service: 'fit' };

describe('the price waiting for staff', () => {
  it('reads only a whole proposal', () => {
    expect(readPriceProposal({ customerPriceProposal: { totalPence: 12_345, proposedAt: minutesAgo(1), etaMinutes: 14 } }))
      .toEqual({ totalPence: 12_345, proposedAt: minutesAgo(1), etaMinutes: 14, remindedAt: null, discount: null });
    expect(readPriceProposal({ customerPriceProposal: { totalPence: 0, proposedAt: minutesAgo(1) } })).toBeNull();
    expect(readPriceProposal({ customerPriceProposal: { totalPence: 12.5, proposedAt: minutesAgo(1) } })).toBeNull();
    expect(readPriceProposal({ customerPriceProposal: { totalPence: 100, proposedAt: 'soon' } })).toBeNull();
    expect(readPriceProposal(null)).toBeNull();
  });

  it('is added and removed without touching the rest of the quote', () => {
    const proposal = { totalPence: 9480, proposedAt: minutesAgo(0), etaMinutes: null, remindedAt: null, discount: null };
    const added = withPriceProposal({ total: 94.8 }, proposal);
    expect(added).toEqual({ total: 94.8, customerPriceProposal: proposal });
    expect(withoutPriceProposal(added)).toEqual({ total: 94.8 });
  });

  it('tells the customer we will call after ten minutes, and is priced again after an hour', () => {
    expect(proposalOverdue({ proposedAt: minutesAgo(9.9) }, NOW)).toBe(false);
    expect(proposalOverdue({ proposedAt: minutesAgo(10) }, NOW)).toBe(true);
    expect(proposalStale({ proposedAt: minutesAgo(59) }, NOW)).toBe(false);
    expect(proposalStale({ proposedAt: minutesAgo(60) }, NOW)).toBe(true);
  });

  it('turns the total the admin typed into an adjustment, to the penny', () => {
    expect(adjustmentForTotal(0, 9480, 9000)).toBe(-4.8);
    expect(adjustmentForTotal(0, 9480, 9480)).toBe(0);
    expect(adjustmentForTotal(-4.8, 9000, 10_000)).toBe(5.2);
    expect(adjustmentForTotal(12.34, 20_000, 20_001)).toBe(12.35);
    expect(adjustmentForTotal(Number.NaN, 5000, 6000)).toBe(10);
  });

  it('counts the page as open only if it asked in the last twenty seconds', () => {
    expect(pageOpen({ customerPageSeenAt: new Date(NOW.getTime() - 19_000).toISOString() }, NOW)).toBe(true);
    expect(pageOpen({ customerPageSeenAt: new Date(NOW.getTime() - 21_000).toISOString() }, NOW)).toBe(false);
    expect(pageOpen({}, NOW)).toBe(false);
  });

  it('alerts staff with the name, amount and tyre, and texts the customer the link', () => {
    expect(priceConfirmPush('Sam', 22_786, ['2 x 235/65 R16C Budget'])).toEqual({
      title: 'Confirm the price', body: 'Sam: £227.86 for 2 x 235/65 R16C Budget. Open to confirm or change it.',
    });
    expect(priceConfirmPush(' ', 5000, [], 'reminder')).toEqual({
      title: 'Price still waiting for you', body: 'A customer is still waiting: £50.00. Open to confirm or change it.',
    });
    expect(priceConfirmPush('Sam', 5000, [], 'overdue')).toEqual({
      title: 'Call the customer', body: 'Sam was told we will call: £50.00. Call them, or confirm the price.',
    });
    // A job without a tyre is named by its service, so staff know a repair from a fitting.
    expect(proposalTyreLabels({ tyreLines: [] }, 'repair')).toEqual(['puncture repair']);
    expect(priceConfirmPush('Sam', 7900, proposalTyreLabels({}, 'repair'))).toEqual({
      title: 'Confirm the price', body: 'Sam: £79.00 for puncture repair. Open to confirm or change it.',
    });
    expect(proposalTyreLabels({}, 'locking_nut')).toEqual(['locking wheel nut removal']);
    // A repair for more than one puncture says how many.
    const repairs = (quantity: number) => ({ lineItems: [{ label: `Puncture Repair × ${quantity}`, quantity, amount: 30 * quantity, type: 'service', code: 'LABOUR_REPAIR' }] });
    expect(proposalTyreLabels(repairs(2), 'repair')).toEqual(['2 x puncture repair']);
    expect(proposalTyreLabels(repairs(1), 'repair')).toEqual(['puncture repair']);
    expect(proposalTyreLabels({}, 'fit')).toEqual([]);
    expect(proposalTyreLabels({})).toEqual([]);
    expect(priceReadySms(22_786, 'https://www.tyrerescue.uk/locate/abc'))
      .toBe('Tyre Rescue: your price is ready, £227.86. Tap to book and pay: https://www.tyrerescue.uk/locate/abc');
  });
});

describe('the total a confirmation set', () => {
  const confirmed = (adjustment: unknown) => ({ customerPriceConfirmed: { at: NOW.toISOString(), by: admin, workedOutPence: 11_000, totalPence: 11_000, adjustment } });
  const set = { before: null, after: '10.00', reasonBefore: null, reasonAfter: 'Price set by staff' };

  it('is put back before the price is worked out again', () => {
    expect(confirmationAdjustmentToUndo(confirmed(set), { adminAdjustmentAmount: '10.00', adminAdjustmentReason: 'Price set by staff' }))
      .toEqual({ adminAdjustmentAmount: null, adminAdjustmentReason: null });
    expect(confirmationAdjustmentToUndo(confirmed({ ...set, before: '-5.00', reasonBefore: 'Loyal customer', reasonAfter: 'Loyal customer' }),
      { adminAdjustmentAmount: '10', adminAdjustmentReason: 'Loyal customer' }))
      .toEqual({ adminAdjustmentAmount: '-5.00', adminAdjustmentReason: 'Loyal customer' });
  });

  it('stays when staff changed the adjustment since, or the confirmation set none', () => {
    expect(confirmationAdjustmentToUndo(confirmed(set), { adminAdjustmentAmount: '12.00', adminAdjustmentReason: 'Price set by staff' })).toBeNull();
    expect(confirmationAdjustmentToUndo(confirmed(set), { adminAdjustmentAmount: '10.00', adminAdjustmentReason: 'Wheel lock' })).toBeNull();
    expect(confirmationAdjustmentToUndo(confirmed(undefined), { adminAdjustmentAmount: null, adminAdjustmentReason: null })).toBeNull();
    expect(confirmationAdjustmentToUndo({}, { adminAdjustmentAmount: '10.00', adminAdjustmentReason: 'Price set by staff' })).toBeNull();
  });

  it('knows when staff chose to call instead', () => {
    expect(priceDeclined({ customerPriceDeclined: { at: NOW.toISOString() } })).toBe(true);
    expect(priceDeclined({})).toBe(false);
  });
});

const enumNames = new Set((Object.values(schema) as unknown[])
  .filter((value): value is { enumName: string } => typeof value === 'function' && 'enumName' in value)
  .map((value) => value.enumName));
function createTableSql(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns.map((column) => {
    const type = column.getSQLType();
    const base = type.replace(/\[\]$/, '');
    return `"${column.name}" ${enumNames.has(base) ? type.replace(base, 'text') : type}${column.primary ? ' PRIMARY KEY' : ''}`;
  });
  return `CREATE TABLE "${config.name}" (${columns.join(', ')});`;
}

describe('the price store, on PostgreSQL', () => {
  let pg: PGlite;
  let number = 0;

  beforeAll(async () => {
    pg = new PGlite();
    state.db = drizzle(pg, { schema });
    await pg.exec([schema.users, schema.adminDeviceSessions, schema.adminPushTokens, schema.quickBookings].map(createTableSql).join('\n'));
  }, 30_000);
  afterAll(async () => { await pg.close(); });
  beforeEach(async () => {
    push.mockClear();
    forgetPriceConfirmationReady();
    await pg.exec(`TRUNCATE quick_bookings, admin_push_tokens, admin_device_sessions, users;
      INSERT INTO users (id, name, email, role, email_verified) VALUES ('${admin}', 'Owner', 'owner@example.test', 'admin', TRUE);`);
  });

  async function phone(appVersion: string | null, extra: { revoked?: boolean; seenDaysAgo?: number; push?: boolean; platform?: string } = {}) {
    const id = `20000000-0000-4000-8000-${String(++number).padStart(12, '0')}`;
    await pg.query(`INSERT INTO admin_device_sessions (id, user_id, token_hash, platform, app_version, last_seen_at, revoked_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, admin, `hash-${number}`, extra.platform ?? 'ios', appVersion,
      new Date(NOW.getTime() - (extra.seenDaysAgo ?? 0) * 86_400_000), extra.revoked ? NOW : null]);
    if (extra.push !== false) {
      await pg.query(`INSERT INTO admin_push_tokens (id, user_id, device_session_id, token, platform)
        VALUES (gen_random_uuid(), $1, $2, $3, 'ios')`, [admin, id, `ExponentPushToken[${number}]`]);
    }
  }

  async function quote(breakdown: Record<string, unknown>, extra: { bookingId?: string; linkExpiry?: Date | null; status?: string } = {}) {
    const id = `40000000-0000-4000-8000-${String(++number).padStart(12, '0')}`;
    await pg.query(`INSERT INTO quick_bookings (id, customer_name, customer_phone, service_type, status, distance_km, price_breakdown, location_link_expiry, booking_id)
      VALUES ($1, 'Sam', '07700900123', 'fit', $2, '8.05', $3, $4, $5)`,
    [id, extra.status ?? 'location_received', JSON.stringify(breakdown),
      extra.linkExpiry === undefined ? new Date(NOW.getTime() + 3_600_000) : extra.linkExpiry, extra.bookingId ?? null]);
    return id;
  }
  const proposal = (minutes: number, extra: Record<string, unknown> = {}) => ({
    customerPriceProposal: { totalPence: 22_786, proposedAt: minutesAgo(minutes), etaMinutes: 14, remindedAt: null, ...extra },
    tyreLines: [line], bookingType: 'emergency',
  });
  const breakdownOf = async (id: string) =>
    (await pg.query<{ price_breakdown: Record<string, unknown> }>('SELECT price_breakdown FROM quick_bookings WHERE id = $1', [id])).rows[0].price_breakdown;

  it('is on only once an admin iPhone runs Assisted Chat 1.0.28 or later and can get alerts', async () => {
    expect(await adminPriceConfirmationReady(NOW)).toBe(false);
    await phone('1.0.27');
    await phone('1.0.29', { revoked: true });
    await phone('1.0.30', { seenDaysAgo: 20 });
    await phone('1.0.31', { push: false });
    await phone('1.0.32', { platform: 'web' });
    await phone('build-7');
    await phone(null);
    expect(await adminPriceConfirmationReady(NOW)).toBe(false);
    await phone('1.0.28');
    expect(await adminPriceConfirmationReady(NOW)).toBe(true);
  });

  it('does not count the iPhone of a suspended admin', async () => {
    await phone('1.0.28');
    expect(await adminPriceConfirmationReady(NOW)).toBe(true);
    await pg.query('UPDATE users SET staff_suspended_at = now() WHERE id = $1', [admin]);
    expect(await adminPriceConfirmationReady(NOW)).toBe(false);
  });

  it('counts a later minor version as newer, and a lower one as older', async () => {
    await phone('1.0.100');
    expect(await adminPriceConfirmationReady(NOW)).toBe(true);
    await pg.exec(`UPDATE admin_device_sessions SET app_version = '0.9.99'`);
    expect(await adminPriceConfirmationReady(NOW)).toBe(false);
    await pg.exec(`UPDATE admin_device_sessions SET app_version = '1.1'`);
    expect(await adminPriceConfirmationReady(NOW)).toBe(true);
  });

  it('never answers "not needed" because the database failed', async () => {
    const real = state.db;
    const broken = { execute: async () => { throw new Error('connection lost'); } } as unknown as typeof real;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Nothing known yet: the caller is told it failed.
      state.db = broken;
      await expect(adminPriceConfirmationReady(NOW)).rejects.toThrow('connection lost');
      // The last answer stands for a while...
      state.db = real;
      await phone('1.0.28');
      expect(await adminPriceConfirmationReady(NOW)).toBe(true);
      state.db = broken;
      expect(await adminPriceConfirmationReady(new Date(NOW.getTime() + 29 * 60_000))).toBe(true);
      // ...but not for ever.
      await expect(adminPriceConfirmationReady(new Date(NOW.getTime() + 31 * 60_000))).rejects.toThrow('connection lost');
    } finally {
      state.db = real;
      quiet.mockRestore();
    }
  });

  it('reminds once, three minutes in, for an open link that is not booked', async () => {
    const due = await quote(proposal(3.5));
    const fresh = await quote(proposal(2));
    const reminded = await quote(proposal(5, { remindedAt: minutesAgo(1) }));
    const booked = await quote(proposal(5), { bookingId: '50000000-0000-4000-8000-000000000001' });
    const closed = await quote(proposal(5), { linkExpiry: new Date(NOW.getTime() - 31 * 60_000) });
    const ancient = await quote(proposal(90));
    const noProposal = await quote({ tyreLines: [line] });

    expect(await remindPendingPriceConfirmations(NOW)).toEqual({ reminded: 1, overdue: 0 });
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith({
      kind: 'price_confirm_reminder',
      title: 'Price still waiting for you',
      body: 'Sam is still waiting: £227.86 for 2 x 235/65 R16C Budget. Open to confirm or change it.',
      data: { quickBookingId: due, proposedAt: minutesAgo(3.5) },
    });
    expect(readPriceProposal(await breakdownOf(due))?.remindedAt).toBe(NOW.toISOString());
    // The rest of the quote is kept.
    expect((await breakdownOf(due)).tyreLines).toEqual([line]);
    for (const id of [fresh, reminded, booked, closed, ancient, noProposal]) {
      expect(readPriceProposal(await breakdownOf(id))?.remindedAt ?? null).toBe(id === reminded ? minutesAgo(1) : null);
    }

    // A second run sends nothing more.
    expect(await remindPendingPriceConfirmations(NOW)).toEqual({ reminded: 0, overdue: 0 });
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('tells staff to call once the customer has been told we will, once', async () => {
    const reminded = await quote(proposal(10.5, { remindedAt: minutesAgo(7) }));
    // Never reminded (the job was down): the call alert only, not both.
    const missed = await quote(proposal(12));
    const notYet = await quote(proposal(9, { remindedAt: minutesAgo(6) }));

    expect(await remindPendingPriceConfirmations(NOW)).toEqual({ reminded: 0, overdue: 2 });
    expect(push).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenCalledWith({
      kind: 'price_confirm_reminder',
      title: 'Call the customer',
      body: 'Sam was told we will call: £227.86 for 2 x 235/65 R16C Budget. Call them, or confirm the price.',
      data: { quickBookingId: reminded, proposedAt: minutesAgo(10.5) },
    });
    const sentFor = (push.mock.calls as unknown as Array<[{ data: { quickBookingId: string } }]>).map(([call]) => call.data.quickBookingId);
    expect(sentFor.sort())
      .toEqual([missed, reminded].sort());
    expect((await breakdownOf(notYet)).customerPriceProposal).not.toHaveProperty('overdueAlertedAt');

    expect(await remindPendingPriceConfirmations(NOW)).toEqual({ reminded: 0, overdue: 0 });
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('lists the prices waiting, customers on their page first, oldest first, with what the pop-up shows', async () => {
    const newer = await quote(proposal(1));
    const older = await quote({ ...proposal(12), bookingType: 'scheduled', scheduledAt: '2026-12-16T09:00:00.000Z' });
    const onPage = await quote({ ...proposal(0.5), customerPageSeenAt: new Date(NOW.getTime() - 5_000).toISOString() });
    await quote(proposal(5), { status: 'dispatched' });
    await quote({ tyreLines: [line] });
    // Left for over an hour: worked out again if the customer asks, not shown.
    await quote(proposal(61));

    const items = await listPendingPriceConfirmations(NOW);
    expect(items.map((item) => item.quickBookingId)).toEqual([onPage, older, newer]);
    expect(items[0].pageOpen).toBe(true);
    expect(items[2]).toEqual({
      quickBookingId: newer,
      customerName: 'Sam',
      customerPhone: '07700900123',
      serviceType: 'fit',
      totalPence: 22_786,
      proposedAt: minutesAgo(1),
      overdue: false,
      pageOpen: false,
      etaMinutes: 14,
      distanceMiles: 5,
      bookingType: 'emergency',
      scheduledAt: null,
      tyres: [{ size: '235/65 R16C', brand: 'Budget', pattern: 'P', quantity: 2 }],
      discount: null,
    });
    expect(items[1]).toMatchObject({ overdue: true, bookingType: 'scheduled', scheduledAt: '2026-12-16T09:00:00.000Z' });
  });

  it('notes the open page in the quote without undoing anything else', async () => {
    const id = await quote(proposal(1));
    await markCustomerPageSeen(id, await breakdownOf(id), NOW);
    const saved = await breakdownOf(id);
    expect(saved.customerPageSeenAt).toBe(NOW.toISOString());
    expect(saved.tyreLines).toEqual([line]);
    expect(readPriceProposal(saved)?.totalPence).toBe(22_786);

    // Asked again within five seconds: not written again.
    await markCustomerPageSeen(id, saved, new Date(NOW.getTime() + 3_000));
    expect((await breakdownOf(id)).customerPageSeenAt).toBe(NOW.toISOString());
    await markCustomerPageSeen(id, saved, new Date(NOW.getTime() + 6_000));
    expect((await breakdownOf(id)).customerPageSeenAt).toBe(new Date(NOW.getTime() + 6_000).toISOString());
  });
});
