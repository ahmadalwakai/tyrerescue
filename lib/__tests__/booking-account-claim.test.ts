import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { SignJWT } from 'jose';
import * as schema from '../db/schema';

const SECRET = 'claim-test-secret-'.padEnd(48, 'x');

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase<typeof schema>,
  session: null as null | { user: { id: string; email: string; name: string; role: string; sessionVersion?: number } },
  send: vi.fn(),
}));
vi.mock('@/lib/db', async () => {
  const real = await import('../db/schema');
  return {
    ...real,
    db: new Proxy({}, { get(_, key) {
      const value = Reflect.get(state.db, key);
      return typeof value === 'function' ? value.bind(state.db) : value;
    } }),
  };
});
vi.mock('@/lib/auth', () => ({ authMobile: async () => state.session, auth: async () => state.session }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: (...args: unknown[]) => state.send(...args) }));

import { POST as requestLink } from '@/app/api/customer-booking/[ref]/account/route';
import { POST as claimPost } from '@/app/api/account/claim/route';
import {
  BOOKING_CLAIM_LIFETIME_SECONDS, claimAccountPhone, claimNamePrefill, claimPhoneDigest, claimPhoneDigestMatches, claimPhoneMatches,
  maskEmail, signBookingClaimToken, verifyBookingClaimToken,
  type ClaimMode,
} from '@/lib/account/booking-claim';
import { attachToExistingAccount, resolveClaimView } from '@/lib/account/booking-claim-store';
import { signCustomerBookingAccessToken, verifyCustomerBookingAccessToken } from '@/lib/customer-booking-access';
import { _resetRateLimitForTests } from '@/lib/security/rate-limit';

const pg = new PGlite();

beforeAll(async () => {
  const dialect = new PgDialect();
  for (const table of [schema.users, schema.bookings] as PgTable[]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      const references = name === 'bookings' && column.name === 'user_id' ? ' REFERENCES users(id)' : '';
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${column.isUnique ? ' UNIQUE' : ''}${defaultSql}${references}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  state.db = drizzle(pg, { schema });
}, 30_000);

beforeEach(async () => {
  vi.stubEnv('CUSTOMER_BOOKING_ACCESS_SECRET', SECRET);
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
  _resetRateLimitForTests();
  state.session = null;
  state.send.mockReset().mockResolvedValue({ success: true, notificationId: 'n1' });
  await pg.exec('TRUNCATE bookings, users CASCADE');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
afterAll(async () => { await pg.close(); });

let refCounter = 0;
async function seedBooking(overrides: Partial<typeof schema.bookings.$inferInsert> = {}) {
  refCounter += 1;
  const [row] = await state.db.insert(schema.bookings).values({
    refNumber: `TYR-2026-CLM${String(refCounter).padStart(4, '0')}`, status: 'paid', bookingType: 'emergency', serviceType: 'repair',
    addressLine: '1 Private Road', lat: '55.8', lng: '-4.2', customerName: 'Sam Smith', customerEmail: 'sam.smith@gmail.com',
    customerPhone: '07700900123', priceSnapshot: {}, subtotal: '50', vatAmount: '10', totalAmount: '60',
    ...overrides,
  }).returning();
  return row;
}
async function seedUser(overrides: Partial<typeof schema.users.$inferInsert> = {}) {
  const [row] = await state.db.insert(schema.users).values({
    email: 'sam.smith@gmail.com', name: 'Sam Existing', passwordHash: await bcrypt.hash('OldPass123', 4),
    role: 'customer', emailVerified: true, ...overrides,
  }).returning();
  return row;
}
const allUsers = () => state.db.select().from(schema.users);
const bookingOwner = async (id: string) =>
  (await state.db.select({ userId: schema.bookings.userId }).from(schema.bookings).where(eq(schema.bookings.id, id)))[0].userId;

async function accessHeaders(booking: { id: string; refNumber: string }) {
  return { 'x-booking-access': await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber }) };
}
function askForLink(ref: string, body?: unknown, headers: Record<string, string> = {}) {
  return requestLink(
    new Request(`https://www.tyrerescue.uk/api/customer-booking/${ref}/account`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ ref }) },
  );
}
function claim(body: Record<string, unknown>) {
  return claimPost(new Request('https://www.tyrerescue.uk/api/account/claim', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}
function sentLinkToken(call = 0): string {
  const html = state.send.mock.calls[call][0].html as string;
  const match = html.match(/\/account\/claim\?token=([^"&<\s]+)/);
  return decodeURIComponent(match![1]);
}
const signedInAs = (user: { id: string; email: string; customerSessionVersion?: number }, role = 'customer') => {
  state.session = { user: { id: user.id, email: user.email, name: 'x', role, sessionVersion: user.customerSessionVersion ?? 0 } };
};

describe('claim token', () => {
  const input = { bookingId: '00000000-0000-4000-8000-000000000001', refNumber: 'TYR-2026-ABC', email: 'sam@gmail.com', mode: 'typed' as const };

  beforeEach(() => { vi.stubEnv('CUSTOMER_BOOKING_ACCESS_SECRET', SECRET); });

  it('round-trips the booking, reference, email and mode', async () => {
    const token = await signBookingClaimToken({ ...input, email: '  Sam@Gmail.COM ', refNumber: 'tyr-2026-abc' });
    expect(await verifyBookingClaimToken(token)).toEqual(input);
    expect(await verifyBookingClaimToken(await signBookingClaimToken({ ...input, mode: 'booking' }))).toEqual({ ...input, mode: 'booking' });
  });

  it('is not a booking access link, and a booking access link is not a claim', async () => {
    const claimToken = await signBookingClaimToken(input);
    const accessToken = await signCustomerBookingAccessToken({ bookingId: input.bookingId, refNumber: input.refNumber });
    expect(await verifyBookingClaimToken(accessToken)).toBeNull();
    expect(await verifyCustomerBookingAccessToken(claimToken, { id: input.bookingId, refNumber: input.refNumber })).toBe(false);
  });

  it('stops working after 7 days', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
    const token = await signBookingClaimToken(input);
    vi.setSystemTime(new Date(Date.parse('2026-12-15T10:00:00Z') + (BOOKING_CLAIM_LIFETIME_SECONDS - 60) * 1000));
    expect(await verifyBookingClaimToken(token)).not.toBeNull();
    vi.setSystemTime(new Date(Date.parse('2026-12-15T10:00:00Z') + (BOOKING_CLAIM_LIFETIME_SECONDS + 1) * 1000));
    expect(await verifyBookingClaimToken(token)).toBeNull();
  });

  it('rejects a changed payload, another key, a wrong purpose, a forged mode and a longer life', async () => {
    const token = await signBookingClaimToken(input);
    const [header, payload, signature] = token.split('.');
    const forge = (changes: Record<string, unknown>) => `${header}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), ...changes })).toString('base64url')}.${signature}`;
    expect(await verifyBookingClaimToken(forge({ email: 'thief@gmail.com' }))).toBeNull();
    // A typed-address link cannot be turned into one that skips the phone check.
    expect(await verifyBookingClaimToken(forge({ m: 'booking' }))).toBeNull();

    const key = new TextEncoder().encode(SECRET);
    const build = (claims: Record<string, unknown>, life: number, signingKey = key, audience = 'booking-account-claim') => new SignJWT({ purpose: 'booking_account_claim', refNumber: input.refNumber, email: input.email, m: 'typed', ...claims })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('tyrerescue').setAudience(audience)
      .setSubject(input.bookingId).setIssuedAt().setExpirationTime(`${life}s`).sign(signingKey);
    expect(await verifyBookingClaimToken(await build({}, 60))).toEqual(input);
    expect(await verifyBookingClaimToken(await build({}, 60, key, 'customer-booking'))).toBeNull();
    expect(await verifyBookingClaimToken(await build({}, 60, new TextEncoder().encode('another-secret-'.padEnd(48, 'y'))))).toBeNull();
    expect(await verifyBookingClaimToken(await build({ purpose: 'customer_booking_access' }, 60))).toBeNull();
    expect(await verifyBookingClaimToken(await build({}, BOOKING_CLAIM_LIFETIME_SECONDS + 3600))).toBeNull();
    expect(await verifyBookingClaimToken(await build({ email: 'Sam@gmail.com' }, 60))).toBeNull();
    expect(await verifyBookingClaimToken(await build({ m: undefined }, 60))).toBeNull();
    expect(await verifyBookingClaimToken(await build({ m: 'admin' }, 60))).toBeNull();
    expect(await verifyBookingClaimToken('')).toBeNull();
    expect(await verifyBookingClaimToken(undefined)).toBeNull();
  });

  it('masks the address and drops placeholder names', () => {
    expect(maskEmail('Sam.Smith@gmail.com')).toBe('sa***@gmail.com');
    expect(maskEmail('jo@x.uk')).toBe('j***@x.uk');
    expect(claimNamePrefill('Walk-in customer')).toBe('');
    expect(claimNamePrefill(' Walk-in ')).toBe('');
    expect(claimNamePrefill('07700900123')).toBe('');
    expect(claimNamePrefill('  Sam   Smith ')).toBe('Sam Smith');
  });

  it('compares phone numbers however they were written', () => {
    expect(claimPhoneMatches('+44 7700 900123', '07700900123')).toBe(true);
    expect(claimPhoneMatches('0044 (0)7700-900-123'.replace('(0)', ''), '07700 900123')).toBe(true);
    expect(claimPhoneMatches('447700900123', '+447700900123')).toBe(true);
    expect(claimPhoneMatches('7700900123', '07700900123')).toBe(true);
    expect(claimPhoneMatches('07700900124', '07700900123')).toBe(false);
    expect(claimPhoneMatches('', '07700900123')).toBe(false);
    expect(claimPhoneMatches(undefined, '07700900123')).toBe(false);
    expect(claimPhoneMatches('123', '123')).toBe(false);
    expect(claimPhoneMatches('07700900123', '')).toBe(false);
    // The staff app's placeholder is never anyone's number.
    expect(claimPhoneMatches('0000000000', '0000000000')).toBe(false);
    expect(claimPhoneMatches('00000000', '00000000')).toBe(false);
  });

  it('signs only a keyed digest of a typed number, never the number', async () => {
    const base = { bookingId: '11111111-1111-4111-8111-111111111111', refNumber: 'TYR-2026-ABC', email: 'a@gmail.com' };
    const token = await signBookingClaimToken({ ...base, mode: 'typed', phone: ' 07700 900123 ' });
    const digest = await claimPhoneDigest('07700900123');
    expect(digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await verifyBookingClaimToken(token)).toEqual({ ...base, mode: 'typed', phoneDigest: digest });
    // Anyone holding the link can read its payload without the key: no number in it.
    const payload = Buffer.from(token.split('.')[1], 'base64url').toString('utf8');
    expect(payload.replace(/\D/g, '')).not.toContain('7700900123');
    expect(payload).not.toMatch(/"p"/);
    // The same number however it is written; a different one does not match.
    for (const same of ['+44 7700 900123', '0044 (0)7700-900123', '07700900123']) {
      expect(await claimPhoneDigestMatches(same, digest!)).toBe(true);
    }
    for (const other of ['07700900124', '', '0000000000', undefined]) {
      expect(await claimPhoneDigestMatches(other, digest!)).toBe(false);
    }
    await expect(signBookingClaimToken({ ...base, mode: 'booking', phone: '07700900123' })).rejects.toThrow();
    await expect(signBookingClaimToken({ ...base, mode: 'typed', phone: '0000000000' })).rejects.toThrow();
    const key = new TextEncoder().encode(SECRET);
    const forge = (claims: Record<string, unknown>) => new SignJWT({ purpose: 'booking_account_claim', refNumber: base.refNumber, email: base.email, ...claims })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('tyrerescue').setAudience('booking-account-claim')
      .setSubject(base.bookingId).setIssuedAt().setExpirationTime('1h').sign(key);
    for (const claims of [
      { m: 'booking', p: '07700900123' },
      { m: 'typed', p: '07700900123' },
      { m: 'typed', p: '0000000000' },
      { m: 'booking', ph: digest },
      { m: 'typed', ph: 'short' },
      { m: 'typed', ph: 7700900123 },
      { m: 'typed', ph: digest, p: '07700900123' },
    ]) {
      expect(await verifyBookingClaimToken(await forge(claims))).toBeNull();
    }
  });
});

describe('POST /api/customer-booking/[ref]/account', () => {
  it('answers 404 without the booking\'s access, the same as for an unknown reference', async () => {
    const booking = await seedBooking();
    const other = await seedBooking();
    const responses = [
      await askForLink(booking.refNumber, {}),
      await askForLink('TYR-2026-NOPE0000', {}, await accessHeaders(booking)),
      await askForLink(booking.refNumber, {}, await accessHeaders(other)),
    ];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Booking not found', code: 'NOT_FOUND' });
    }
    expect(state.send).not.toHaveBeenCalled();
  });

  it('takes the location page\'s view-only token for the email request', async () => {
    const booking = await seedBooking();
    const link = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber, scope: 'link' });
    const response = await askForLink(booking.refNumber, undefined, { 'x-booking-access': link });
    expect(response.status).toBe(200);
    expect(state.send.mock.calls[0][0]).toMatchObject({ to: 'sam.smith@gmail.com' });
  });

  it('emails a claim link for the booking\'s own address and creates no account', async () => {
    const booking = await seedBooking();
    const response = await askForLink(booking.refNumber.toLowerCase(), undefined, await accessHeaders(booking));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true, email: 'sa***@gmail.com' });

    const mail = state.send.mock.calls[0][0];
    expect(mail).toMatchObject({ to: 'sam.smith@gmail.com', type: 'booking-account-claim', bookingId: booking.id, sender: { name: 'Tyre Rescue' } });
    expect(mail.subject).toContain('Finish your Tyre Rescue account');
    expect(mail.html).toContain(`https://www.tyrerescue.uk/account/claim?token=`);
    expect(mail.html).not.toContain('1 Private Road');
    expect(await verifyBookingClaimToken(sentLinkToken())).toEqual({ bookingId: booking.id, refNumber: booking.refNumber, email: 'sam.smith@gmail.com', mode: 'booking' });
    expect(mail.html).not.toContain('mobile number you gave us');
    expect(await allUsers()).toHaveLength(0);
    expect(await bookingOwner(booking.id)).toBeNull();
  });

  it.each([
    ['another address', { email: 'thief@gmail.com' }],
    ['an invalid address', { email: 'not an email' }],
  ])('sends to the booking\'s own address when given %s', async (_label, body) => {
    const booking = await seedBooking();
    const response = await askForLink(booking.refNumber, body, await accessHeaders(booking));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true, email: 'sa***@gmail.com' });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.send.mock.calls[0][0].to).toBe('sam.smith@gmail.com');
    expect(await verifyBookingClaimToken(sentLinkToken())).toMatchObject({ email: 'sam.smith@gmail.com', mode: 'booking' });
  });

  it('uses the address typed for a placeholder booking, and marks the link as needing the phone', async () => {
    const booking = await seedBooking({ customerEmail: 'phone-booking@tyrerescue.uk' });
    const response = await askForLink(booking.refNumber, { email: '  New.Person@Outlook.COM ' }, await accessHeaders(booking));
    expect(await response.json()).toEqual({ sent: true, email: 'ne***@outlook.com' });
    expect(state.send.mock.calls[0][0].to).toBe('new.person@outlook.com');
    expect(state.send.mock.calls[0][0].html).toContain('mobile number you gave us for this booking');
    const signed = await verifyBookingClaimToken(sentLinkToken());
    expect(signed).toMatchObject({ email: 'new.person@outlook.com', mode: 'typed' });
    expect(signed).not.toHaveProperty('phoneDigest');
  });

  it.each<[string, { customerEmail?: string }, string | undefined, string | undefined]>([
    ['a placeholder booking, typed address', { customerEmail: 'phone-booking@tyrerescue.uk' }, 'nobody.yet@gmail.com', 'sam.smith@gmail.com'],
    ['a booking with its own address', {}, undefined, undefined],
  ])('gives the same answer whether or not an account uses the address (%s)', async (_label, overrides, freshEmail, knownEmail) => {
    const booking = await seedBooking(overrides);
    const other = await seedBooking({ ...overrides, customerEmail: overrides.customerEmail ?? 'nobody.yet@gmail.com' });
    const fresh = await askForLink(
      (freshEmail ? booking : other).refNumber, freshEmail ? { email: freshEmail } : {}, await accessHeaders(freshEmail ? booking : other));
    await seedUser({ email: 'sam.smith@gmail.com' });
    const known = await askForLink(booking.refNumber, knownEmail ? { email: knownEmail } : {}, await accessHeaders(booking));

    expect(fresh.status).toBe(200);
    expect(fresh.status).toBe(known.status);
    expect(Object.keys(await fresh.json())).toEqual(Object.keys(await known.json()));
    expect([...fresh.headers.keys()].sort()).toEqual([...known.headers.keys()].sort());
    // Only the email itself differs.
    expect(state.send.mock.calls[0][0].subject).toContain('Finish your Tyre Rescue account');
    expect(state.send.mock.calls[1][0].subject).toContain(`Add booking ${booking.refNumber}`);
    expect(state.send.mock.calls[1][0].html).toContain('Sign in to add booking');
  });

  it.each([
    ['no address', {}],
    ['not an email', { email: 'sam at gmail' }],
    ['an empty string', { email: '   ' }],
    ['a number', { email: 12 }],
    ['a placeholder domain', { email: 'sam@example.com' }],
  ])('asks a placeholder booking for an address: refuses %s with INVALID_EMAIL', async (_label, body) => {
    const booking = await seedBooking({ customerEmail: 'phone-booking@tyrerescue.uk' });
    const response = await askForLink(booking.refNumber, body, await accessHeaders(booking));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('INVALID_EMAIL');
    expect(state.send).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'none', '12345', '+44 12', '0000000000', '00000000'])(
    'asks a booking with no usable phone (%j) for a mobile number next to the email', async (customerPhone) => {
      const booking = await seedBooking({ customerEmail: 'phone-booking@tyrerescue.uk', customerPhone });
      const headers = await accessHeaders(booking);
      const first = await askForLink(booking.refNumber, {}, headers);
      expect(first.status).toBe(400);
      expect(await first.json()).toMatchObject({ code: 'INVALID_EMAIL', needsPhone: true });
      for (const phone of [undefined, '', '0123', '0000000000', 7700900123]) {
        _resetRateLimitForTests(); // 5 asks an hour per caller and booking
        const response = await askForLink(booking.refNumber, { email: 'sam.smith@gmail.com', phone }, headers);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: 'INVALID_PHONE', needsPhone: true });
      }
      expect(state.send).not.toHaveBeenCalled();
    });

  it('signs the number typed into the link for a booking with no number', async () => {
    const booking = await seedBooking({ customerEmail: 'phone-booking@tyrerescue.uk', customerPhone: '0000000000' });
    const response = await askForLink(booking.refNumber, { email: 'sam.smith@gmail.com', phone: '07700 900456' }, await accessHeaders(booking));
    expect(await response.json()).toEqual({ sent: true, email: 'sa***@gmail.com' });
    expect(state.send.mock.calls[0][0].html).toContain('mobile number you gave us for this booking');
    expect(await verifyBookingClaimToken(sentLinkToken())).toMatchObject({
      email: 'sam.smith@gmail.com', mode: 'typed', phoneDigest: await claimPhoneDigest('07700 900456'),
    });
  });

  it('does not ask a booking with a real number for another one', async () => {
    const booking = await seedBooking({ customerEmail: 'phone-booking@tyrerescue.uk' });
    const response = await askForLink(booking.refNumber, {}, await accessHeaders(booking));
    expect(await response.json()).toMatchObject({ code: 'INVALID_EMAIL', needsPhone: false });
  });

  it('refuses a booking already in an account, even for its owner', async () => {
    const owner = await seedUser();
    const booking = await seedBooking({ userId: owner.id });
    signedInAs(owner);
    const response = await askForLink(booking.refNumber, {});
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('ALREADY_LINKED');
    expect(state.send).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'cancelled_refund_pending', 'refunded'])('refuses a %s booking', async (status) => {
    const booking = await seedBooking({ status });
    const response = await askForLink(booking.refNumber, {}, await accessHeaders(booking));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('NOT_AVAILABLE');
    expect(state.send).not.toHaveBeenCalled();
  });

  it('says so when the email could not be sent, but not when it may have gone', async () => {
    const booking = await seedBooking();
    const headers = await accessHeaders(booking);
    state.send.mockResolvedValueOnce({ success: false, error: 'down', notificationId: 'n' });
    const failed = await askForLink(booking.refNumber, {}, headers);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ code: 'EMAIL_FAILED', error: expect.stringContaining('0131 287 7618') });

    state.send.mockResolvedValueOnce({ success: false, mayHaveSent: true, notificationId: 'n' });
    expect((await askForLink(booking.refNumber, {}, headers)).status).toBe(200);
  });

  it('limits how often one caller can ask for a booking', async () => {
    const booking = await seedBooking();
    const headers = await accessHeaders(booking);
    for (let i = 0; i < 5; i += 1) expect((await askForLink(booking.refNumber, {}, headers)).status).toBe(200);
    const limited = await askForLink(booking.refNumber, {}, headers);
    expect(limited.status).toBe(429);
    expect(state.send).toHaveBeenCalledTimes(5);
  });

  it('caps the emails one booking can send, from any address', async () => {
    const booking = await seedBooking();
    const headers = await accessHeaders(booking);
    for (let i = 0; i < 10; i += 1) {
      const response = await askForLink(booking.refNumber, {}, { ...headers, 'x-forwarded-for': `10.0.0.${i}` });
      expect(response.status).toBe(200);
    }
    expect((await askForLink(booking.refNumber, {}, { ...headers, 'x-forwarded-for': '10.0.1.1' })).status).toBe(429);
  });

  it('speaks as the booking\'s brand and links to the site the account lives on', async () => {
    const booking = await seedBooking({ sourceApp: 'kerbside_tyres' });
    expect((await askForLink(booking.refNumber, {}, await accessHeaders(booking))).status).toBe(200);
    const mail = state.send.mock.calls[0][0];
    expect(mail.sender.name).toBe('Kerbside Tyres');
    expect(mail.html).toContain('https://www.tyrerescue.uk/account/claim?token=');
  });
});

describe('POST /api/account/claim: new account', () => {
  async function linkFor(booking: { id: string; refNumber: string }, email = 'sam.smith@gmail.com', mode: ClaimMode = 'booking') {
    return signBookingClaimToken({ bookingId: booking.id, refNumber: booking.refNumber, email, mode });
  }

  it('creates a verified customer like register does, copies the phone and attaches the booking', async () => {
    const booking = await seedBooking();
    const response = await claim({ token: await linkFor(booking), name: '  Sam Smith ', password: 'NewPass123' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ linked: true, created: true, refNumber: booking.refNumber, email: 'sam.smith@gmail.com' });

    const [user] = await allUsers();
    expect(user).toMatchObject({ email: 'sam.smith@gmail.com', name: 'Sam Smith', role: 'customer', emailVerified: true, phone: '07700900123', customerSessionVersion: 0 });
    expect(await bcrypt.compare('NewPass123', user.passwordHash!)).toBe(true);
    expect(user.passwordHash!.startsWith('$2')).toBe(true);
    expect(await bookingOwner(booking.id)).toBe(user.id);
  });

  it.each([
    ['a weak password', { name: 'Sam Smith', password: 'password' }],
    ['a one-letter name', { name: 'S', password: 'NewPass123' }],
    ['no name', { password: 'NewPass123' }],
  ])('refuses %s and writes nothing', async (_label, body) => {
    const booking = await seedBooking();
    const response = await claim({ token: await linkFor(booking), ...body });
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('INVALID_INPUT');
    expect(await allUsers()).toHaveLength(0);
  });

  it('refuses an invalid, expired or tampered link', async () => {
    const booking = await seedBooking();
    const good = await linkFor(booking);
    const tampered = `${good.slice(0, -4)}AAAA`;
    for (const token of ['nope', tampered, await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber })]) {
      const response = await claim({ token, name: 'Sam Smith', password: 'NewPass123' });
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe('INVALID_TOKEN');
    }
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + (BOOKING_CLAIM_LIFETIME_SECONDS + 5) * 1000);
    expect((await (await claim({ token: good, name: 'Sam Smith', password: 'NewPass123' })).json()).code).toBe('INVALID_TOKEN');
    vi.useRealTimers();
    expect(await allUsers()).toHaveLength(0);
  });

  it('never moves a booking that joined an account after the email went out', async () => {
    const owner = await seedUser({ email: 'owner@gmail.com' });
    const booking = await seedBooking();
    const token = await linkFor(booking);
    await state.db.update(schema.bookings).set({ userId: owner.id }).where(eq(schema.bookings.id, booking.id));

    const response = await claim({ token, name: 'Sam Smith', password: 'NewPass123' });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('ALREADY_LINKED');
    expect(await allUsers()).toHaveLength(1);
    expect(await bookingOwner(booking.id)).toBe(owner.id);
  });

  it('does not create a second account when one was registered after the email went out', async () => {
    const booking = await seedBooking();
    const token = await linkFor(booking);
    const registered = await seedUser({ email: 'Sam.Smith@Gmail.com', passwordHash: 'kept-hash' });

    const response = await claim({ token, name: 'Sam Smith', password: 'NewPass123' });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('ACCOUNT_EXISTS');
    const users = await allUsers();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ id: registered.id, passwordHash: 'kept-hash' });
    expect(await bookingOwner(booking.id)).toBeNull();
  });

  it('lets the same link make one account only, even when used twice at once', async () => {
    const booking = await seedBooking();
    const token = await linkFor(booking);
    const [first, second] = await Promise.all([
      claim({ token, name: 'Sam Smith', password: 'NewPass123' }),
      claim({ token, name: 'Sam Smith', password: 'OtherPass456' }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const users = await allUsers();
    expect(users).toHaveLength(1);
    expect(await bookingOwner(booking.id)).toBe(users[0].id);

    const again = await claim({ token, name: 'Sam Smith', password: 'NewPass123' });
    expect(again.status).toBe(409);
    expect(await allUsers()).toHaveLength(1);
  });

  it('gives the booking to whichever of two addresses completes first, and no account to the other', async () => {
    const booking = await seedBooking();
    const typo = await linkFor(booking, 'sam.smtih@gmail.com');
    const right = await linkFor(booking, 'sam.smith@gmail.com');
    expect((await claim({ token: right, name: 'Sam Smith', password: 'NewPass123' })).status).toBe(200);
    const late = await claim({ token: typo, name: 'Stranger', password: 'NewPass123' });
    expect(late.status).toBe(409);
    expect((await late.json()).code).toBe('ALREADY_LINKED');
    const users = await allUsers();
    expect(users.map((u) => u.email)).toEqual(['sam.smith@gmail.com']);
  });

  it('makes no account for the losing address when two addresses complete at once', async () => {
    const booking = await seedBooking();
    const [a, b] = await Promise.all([
      claim({ token: await linkFor(booking, 'sam.smtih@gmail.com'), name: 'Stranger', password: 'NewPass123' }),
      claim({ token: await linkFor(booking, 'sam.smith@gmail.com'), name: 'Sam Smith', password: 'NewPass123' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const users = await allUsers();
    expect(users).toHaveLength(1);
    expect(await bookingOwner(booking.id)).toBe(users[0].id);
  });

  it('limits claim attempts per caller', async () => {
    for (let i = 0; i < 10; i += 1) expect((await claim({ token: 'nope' })).status).toBe(400);
    expect((await claim({ token: 'nope' })).status).toBe(429);
  });
});

describe('POST /api/account/claim: link sent to a typed address', () => {
  const placeholder = { customerEmail: 'phone-booking@tyrerescue.uk', customerName: 'Sam Smith', customerPhone: '07700 900123' };
  const typedLink = (booking: { id: string; refNumber: string }, email = 'typed.person@gmail.com') =>
    signBookingClaimToken({ bookingId: booking.id, refNumber: booking.refNumber, email, mode: 'typed' });

  it.each([
    ['no phone', {}],
    ['an empty phone', { phone: '' }],
    ['another number', { phone: '07700 900999' }],
    ['a too-short number', { phone: '0123' }],
  ])('refuses %s with PHONE_MISMATCH and writes nothing', async (_label, extra) => {
    const booking = await seedBooking(placeholder);
    const response = await claim({ token: await typedLink(booking), name: 'Sam Smith', password: 'NewPass123', ...extra });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'PHONE_MISMATCH', error: expect.stringContaining('0131 287 7618') });
    expect(await allUsers()).toHaveLength(0);
    expect(await bookingOwner(booking.id)).toBeNull();
  });

  it.each(['+44 7700 900123', '07700900123', '447700900123', '0044 7700 900 123'])('creates the account when the booked number is given as %j', async (phone) => {
    const booking = await seedBooking(placeholder);
    const response = await claim({ token: await typedLink(booking), name: 'Sam Smith', password: 'NewPass123', phone });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ linked: true, created: true, email: 'typed.person@gmail.com' });
    const [user] = await allUsers();
    expect(user).toMatchObject({ email: 'typed.person@gmail.com', emailVerified: true, phone: '07700 900123' });
    expect(await bookingOwner(booking.id)).toBe(user.id);
  });

  it('asks for the phone on the attach path too', async () => {
    const user = await seedUser({ email: 'typed.person@gmail.com' });
    const booking = await seedBooking(placeholder);
    signedInAs(user);
    const token = await typedLink(booking);
    for (const phone of [undefined, '07700900000']) {
      const response = await claim(phone === undefined ? { token } : { token, phone });
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe('PHONE_MISMATCH');
    }
    expect(await bookingOwner(booking.id)).toBeNull();
    expect((await claim({ token, phone: '+447700900123' })).status).toBe(200);
    expect(await bookingOwner(booking.id)).toBe(user.id);
  });

  it('checks the number signed into the link when the booking had none, and gives it to the account', async () => {
    const booking = await seedBooking({ ...placeholder, customerPhone: '0000000000' });
    const token = await signBookingClaimToken({
      bookingId: booking.id, refNumber: booking.refNumber, email: 'typed.person@gmail.com', mode: 'typed', phone: '07700 900456',
    });
    for (const phone of ['0000000000', '07700900123', '']) {
      const response = await claim({ token, name: 'Sam Smith', password: 'NewPass123', phone });
      expect((await response.json()).code).toBe('PHONE_MISMATCH');
    }
    expect(await allUsers()).toHaveLength(0);
    const response = await claim({ token, name: 'Sam Smith', password: 'NewPass123', phone: '+44 7700 900456' });
    expect(response.status).toBe(200);
    const [user] = await allUsers();
    // The number just checked, as the customer wrote it.
    expect(user).toMatchObject({ email: 'typed.person@gmail.com', phone: '+44 7700 900456' });
    expect(await bookingOwner(booking.id)).toBe(user.id);
  });

  it.each(['0000000000', '000 000 0000', '00000-000000', '+44 0000000000'])(
    'never copies the placeholder number %s into a new account', async (customerPhone) => {
      const booking = await seedBooking({ customerPhone });
      const token = await signBookingClaimToken({ bookingId: booking.id, refNumber: booking.refNumber, email: 'sam.smith@gmail.com', mode: 'booking' });
      expect((await claim({ token, name: 'Sam Smith', password: 'NewPass123' })).status).toBe(200);
      const [user] = await allUsers();
      expect(user.phone).toBeNull();
    });

  it('creates the account when the number typed is longer than the phone column', async () => {
    const booking = await seedBooking({ ...placeholder, customerPhone: '0000000000' });
    const token = await signBookingClaimToken({
      bookingId: booking.id, refNumber: booking.refNumber, email: 'typed.person@gmail.com', mode: 'typed', phone: '07700 900456',
    });
    const response = await claim({ token, name: 'Sam Smith', password: 'NewPass123', phone: '0044 (0) 7700 900 456' });
    expect(response.status).toBe(200);
    const [user] = await allUsers();
    expect(user.phone).toBe('004407700900456');
  });

  it('keeps an account phone within the column', () => {
    expect(claimAccountPhone('07700 900123')).toBe('07700 900123');
    expect(claimAccountPhone('0044 (0) 7700 900 123')).toBe('004407700900123');
    expect(claimAccountPhone('+44 (0) 7700 - 900 - 123 ext')).toBe('+4407700900123');
    expect(claimAccountPhone(`${'1'.repeat(25)}`)).toBeNull();
    for (const none of ['000 000 0000', '+44 0000000000', '', null, undefined]) expect(claimAccountPhone(none)).toBeNull();
  });

  it('does not need the phone for a link sent to the booking\'s own address', async () => {
    const booking = await seedBooking();
    const token = await signBookingClaimToken({ bookingId: booking.id, refNumber: booking.refNumber, email: 'sam.smith@gmail.com', mode: 'booking' });
    expect((await claim({ token, name: 'Sam Smith', password: 'NewPass123' })).status).toBe(200);
  });

  it('caps tries per booking, from any address', async () => {
    const booking = await seedBooking(placeholder);
    const token = await typedLink(booking);
    const from = (ip: string, phone: string) => claimPost(new Request('https://www.tyrerescue.uk/api/account/claim', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ token, name: 'Sam Smith', password: 'NewPass123', phone }),
    }));
    for (let i = 0; i < 10; i += 1) expect((await from(`10.1.0.${i}`, `0770090${String(i).padStart(4, '0')}`)).status).toBe(400);
    expect((await from('10.1.1.1', '07700900123')).status).toBe(429);
    expect(await allUsers()).toHaveLength(0);
  });
});

describe('POST /api/account/claim: existing account', () => {
  const linkFor = (booking: { id: string; refNumber: string }, email = 'sam.smith@gmail.com', mode: ClaimMode = 'booking') =>
    signBookingClaimToken({ bookingId: booking.id, refNumber: booking.refNumber, email, mode });

  it('needs a session', async () => {
    await seedUser();
    const booking = await seedBooking();
    const response = await claim({ token: await linkFor(booking) });
    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe('SIGN_IN_REQUIRED');
    expect(await bookingOwner(booking.id)).toBeNull();
  });

  it('needs the session to be the account with the link\'s email', async () => {
    await seedUser();
    const other = await seedUser({ email: 'someone.else@gmail.com' });
    const booking = await seedBooking();
    signedInAs(other);
    const response = await claim({ token: await linkFor(booking) });
    expect(response.status).toBe(403);
    // Turned away before the database, with the message that says what to do.
    expect(await response.json()).toMatchObject({ code: 'WRONG_ACCOUNT', error: expect.stringContaining('different account') });
    expect(await bookingOwner(booking.id)).toBeNull();
  });

  it('does not attach to a staff account with the same email', async () => {
    const admin = await seedUser({ role: 'admin' });
    const booking = await seedBooking();
    signedInAs(admin, 'admin');
    const response = await claim({ token: await linkFor(booking) });
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain('different account');
    expect(await bookingOwner(booking.id)).toBeNull();
  });

  it('attaches the booking for the signed-in owner of the email, once', async () => {
    const user = await seedUser({ email: 'Sam.Smith@gmail.com' });
    const booking = await seedBooking();
    signedInAs(user);
    const token = await linkFor(booking);
    const response = await claim({ token });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ linked: true, created: false, refNumber: booking.refNumber, email: 'sam.smith@gmail.com' });
    expect(await bookingOwner(booking.id)).toBe(user.id);
    expect((await claim({ token })).status).toBe(200);
  });

  it('does not attach with a session from before a password reset', async () => {
    const user = await seedUser();
    const booking = await seedBooking();
    signedInAs(user);
    await state.db.update(schema.users).set({ customerSessionVersion: 1 }).where(eq(schema.users.id, user.id));
    const response = await claim({ token: await linkFor(booking) });
    expect(response.status).toBe(403);
    expect(await bookingOwner(booking.id)).toBeNull();
  });

  it('never moves a booking already in another account', async () => {
    const user = await seedUser();
    const owner = await seedUser({ email: 'owner@gmail.com' });
    const booking = await seedBooking();
    const token = await linkFor(booking);
    await state.db.update(schema.bookings).set({ userId: owner.id }).where(eq(schema.bookings.id, booking.id));
    signedInAs(user);
    const response = await claim({ token });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('ALREADY_LINKED');
    expect(await bookingOwner(booking.id)).toBe(owner.id);
  });

  it('will not set a new password on an existing account', async () => {
    const user = await seedUser({ passwordHash: 'kept-hash' });
    const booking = await seedBooking();
    const response = await claim({ token: await linkFor(booking), name: 'Thief', password: 'NewPass123' });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('ACCOUNT_EXISTS');
    const [after] = await state.db.select().from(schema.users).where(eq(schema.users.id, user.id));
    expect(after.passwordHash).toBe('kept-hash');
    expect(await bookingOwner(booking.id)).toBeNull();
  });
});

describe('attachToExistingAccount (the statement itself)', () => {
  const claimFor = (booking: { id: string; refNumber: string }, email = 'sam.smith@gmail.com', mode: ClaimMode = 'booking') =>
    ({ bookingId: booking.id, refNumber: booking.refNumber, email, mode });

  it('attaches only an unowned booking, to a live customer with the link\'s email and session generation', async () => {
    const user = await seedUser();
    const other = await seedUser({ email: 'other@gmail.com' });
    const staff = await seedUser({ email: 'staff@gmail.com', role: 'admin' });
    const suspended = await seedUser({ email: 'gone@gmail.com', customerSuspendedAt: new Date() });

    const owned = await seedBooking({ userId: other.id });
    expect(await attachToExistingAccount(claimFor(owned), { userId: user.id, sessionVersion: 0 })).toBe(false);
    expect(await bookingOwner(owned.id)).toBe(other.id);

    const booking = await seedBooking();
    expect(await attachToExistingAccount(claimFor(booking), { userId: other.id, sessionVersion: 0 })).toBe(false);
    expect(await attachToExistingAccount(claimFor(booking, 'staff@gmail.com'), { userId: staff.id, sessionVersion: 0 })).toBe(false);
    expect(await attachToExistingAccount(claimFor(booking, 'gone@gmail.com'), { userId: suspended.id, sessionVersion: 0 })).toBe(false);
    expect(await attachToExistingAccount(claimFor(booking), { userId: user.id, sessionVersion: 3 })).toBe(false);
    expect(await attachToExistingAccount({ ...claimFor(booking), refNumber: 'TYR-2026-OTHER' }, { userId: user.id, sessionVersion: 0 })).toBe(false);
    expect(await bookingOwner(booking.id)).toBeNull();

    expect(await attachToExistingAccount(claimFor(booking), { userId: user.id, sessionVersion: 0 })).toBe(true);
    expect(await bookingOwner(booking.id)).toBe(user.id);
  });
});

describe('claim page view', () => {
  const claimFor = (booking: { id: string; refNumber: string }, email = 'sam.smith@gmail.com', mode: ClaimMode = 'booking') =>
    ({ bookingId: booking.id, refNumber: booking.refNumber, email, mode });

  it('picks the one next step that fits', async () => {
    const booking = await seedBooking({ customerName: 'Walk-in customer' });
    expect(await resolveClaimView(null, null)).toEqual({ kind: 'invalid' });
    expect(await resolveClaimView({ ...claimFor(booking), refNumber: 'TYR-2026-OTHER' }, null)).toEqual({ kind: 'invalid' });
    expect(await resolveClaimView(claimFor(booking), null)).toEqual({
      kind: 'create', refNumber: booking.refNumber, email: 'sam.smith@gmail.com', namePrefill: '', signedInEmail: null, needsPhone: false,
    });

    const user = await seedUser({ emailVerified: false });
    expect((await resolveClaimView(claimFor(booking), null)).kind).toBe('unverified');
    await state.db.update(schema.users).set({ emailVerified: true }).where(eq(schema.users.id, user.id));
    expect((await resolveClaimView(claimFor(booking), null)).kind).toBe('sign_in');
    expect(await resolveClaimView(claimFor(booking), { id: user.id, email: user.email, role: 'customer' })).toMatchObject({ kind: 'confirm', needsPhone: false });
    expect(await resolveClaimView(claimFor(booking, 'sam.smith@gmail.com', 'typed'), { id: user.id, email: user.email, role: 'customer' }))
      .toMatchObject({ kind: 'confirm', needsPhone: true });
    expect(await resolveClaimView(claimFor(booking), { id: '00000000-0000-4000-8000-000000000009', email: 'x@y.com', role: 'customer' }))
      .toMatchObject({ kind: 'wrong_account', signedInEmail: 'x@y.com' });

    await state.db.update(schema.bookings).set({ userId: user.id }).where(eq(schema.bookings.id, booking.id));
    expect((await resolveClaimView(claimFor(booking), { id: user.id, email: user.email, role: 'customer' })).kind).toBe('already_yours');
    expect((await resolveClaimView(claimFor(booking), null)).kind).toBe('linked_elsewhere');
  });

  it('prefills a real name and refuses staff accounts', async () => {
    const booking = await seedBooking({ customerName: 'Sam Smith' });
    expect(await resolveClaimView(claimFor(booking), null)).toMatchObject({ kind: 'create', namePrefill: 'Sam Smith', needsPhone: false });
    // A typed address may be a stranger's: nothing of the customer's is shown.
    expect(await resolveClaimView(claimFor(booking, 'sam.smith@gmail.com', 'typed'), null))
      .toMatchObject({ kind: 'create', namePrefill: '', needsPhone: true });
    await seedUser({ role: 'driver' });
    expect((await resolveClaimView(claimFor(booking), null)).kind).toBe('unavailable');
  });
});
