import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@/lib/db/schema';

const state = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof drizzle> }));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) }));
import { sendAdminExpoPushWithResult } from '@/lib/notifications/expo-admin-push';

const admin = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
let pg: PGlite;
const relay = vi.fn(async (_url: string, options: { body: string }) => ({ ok: true, json: async () => ({ data: JSON.parse(options.body).map(() => ({ status: 'ok' })) }) }));
beforeAll(async () => {
  pg = new PGlite(); state.db = drizzle(pg, { schema });
  await pg.exec(`CREATE TABLE users(id uuid PRIMARY KEY, role text, email_verified boolean, staff_suspended_at timestamptz,
      staff_session_version integer NOT NULL DEFAULT 0);
    CREATE TABLE admin_device_sessions(id uuid PRIMARY KEY, user_id uuid, revoked_at timestamptz, staff_session_version integer NOT NULL DEFAULT 0);
    CREATE TABLE admin_push_tokens(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, token text, platform text, device_session_id uuid);
    INSERT INTO users VALUES ('${admin}','admin',TRUE),('${other}','admin',TRUE),('10000000-0000-4000-8000-000000000003','customer',TRUE),('10000000-0000-4000-8000-000000000004','admin',FALSE);
    INSERT INTO admin_device_sessions VALUES ('20000000-0000-4000-8000-000000000001','${admin}',NOW());
    INSERT INTO admin_push_tokens(user_id,token,platform,device_session_id) VALUES
      ('${admin}','ExpoPushToken[active_admin]','ios',NULL),('${other}','ExpoPushToken[other_admin]','ios',NULL),
      ('10000000-0000-4000-8000-000000000003','ExpoPushToken[customer]','ios',NULL),
      ('10000000-0000-4000-8000-000000000004','ExpoPushToken[unverified]','ios',NULL),
      ('${admin}','ExpoPushToken[revoked]','ios','20000000-0000-4000-8000-000000000001');`);
}, 30_000);
afterAll(async () => { await pg.close(); });
beforeEach(() => { relay.mockClear(); vi.stubGlobal('fetch', relay); });
afterEach(() => vi.unstubAllGlobals());

describe('responsibility push recipient scope with real PostgreSQL', () => {
  it('only sends to the selected verified admin, excluding customer, unverified and revoked devices', async () => {
    expect(await sendAdminExpoPushWithResult({ title: 'Isolated', body: 'Isolated', badge: 0, recipientUserIds: [admin] })).toEqual({ accepted: 1, failed: 0, unavailable: false });
    const messages = JSON.parse(relay.mock.calls[0][1].body);
    expect(messages.map((message: { to: string }) => message.to)).toEqual(['ExpoPushToken[active_admin]']);
    expect(messages[0].sound).toBe('assisted_notification.wav');
  });

  it('empty targeting means no broadcast and exclusions keep other admins out', async () => {
    expect((await sendAdminExpoPushWithResult({ title: 'Isolated', body: 'Isolated', badge: 0, recipientUserIds: [] })).accepted).toBe(0);
    expect(relay).not.toHaveBeenCalled();
    expect((await sendAdminExpoPushWithResult({ title: 'Isolated', body: 'Isolated', badge: 0, excludeUserIds: [admin] })).accepted).toBe(1);
    expect(JSON.parse(relay.mock.calls[0][1].body).map((message: { to: string }) => message.to)).toEqual(['ExpoPushToken[other_admin]']);
  });
});
