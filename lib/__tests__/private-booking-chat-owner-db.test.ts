import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Disposable PostgreSQL with the real cascading participant deletion behavior.
const pg = new PGlite();
const migration = readFileSync('drizzle/migrations/0037_private_booking_chat_owner.sql', 'utf8');
const original = '10000000-0000-4000-8000-000000000001';
const replacement = '10000000-0000-4000-8000-000000000002';
const booking = '20000000-0000-4000-8000-000000000001';
const conversation = '30000000-0000-4000-8000-000000000001';
const created = '2026-10-20T12:00:00Z';
const later = '2026-10-21T12:00:00Z';

beforeAll(async () => { await pg.waitReady; }, 30_000);
beforeEach(async () => {
  await pg.exec(`DROP TABLE IF EXISTS conversation_participants, booking_conversations, users CASCADE;
    CREATE TABLE users (id uuid PRIMARY KEY);
    CREATE TABLE booking_conversations (id uuid PRIMARY KEY, booking_id uuid, channel text NOT NULL,
      created_at timestamptz, status text NOT NULL DEFAULT 'open');
    CREATE TABLE conversation_participants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id uuid REFERENCES booking_conversations(id) ON DELETE CASCADE,
      user_id uuid REFERENCES users(id) ON DELETE CASCADE, role text NOT NULL, joined_at timestamptz);
  `);
  await pg.query('INSERT INTO users VALUES ($1), ($2)', [original, replacement]);
  await pg.query("INSERT INTO booking_conversations (id, booking_id, channel, created_at) VALUES ($1, $2, 'admin_driver', $3)", [conversation, booking, created]);
});
afterAll(async () => { await pg.close(); });
async function participant(userId: string, joinedAt = created, conversationId = conversation) {
  await pg.query("INSERT INTO conversation_participants (conversation_id, user_id, role, joined_at) VALUES ($1, $2, 'driver', $3)", [conversationId, userId, joinedAt]);
}
async function owner() {
  return (await pg.query<{ private_driver_user_id: string | null }>('SELECT private_driver_user_id FROM booking_conversations WHERE id = $1', [conversation])).rows[0]?.private_driver_user_id;
}

describe('immutable private booking chat ownership migration', () => {
  it('binds the original creation-time recipient and keeps its identity after cascading account deletion', async () => {
    await participant(original);
    await participant(replacement, later);
    await pg.exec(migration);
    expect(await owner()).toBe(original);
    await pg.query('DELETE FROM users WHERE id = $1', [original]);
    expect((await pg.query('SELECT user_id FROM conversation_participants')).rows).toEqual([{ user_id: replacement }]);
    expect(await owner()).toBe(original);
    await pg.exec(migration);
    expect(await owner()).toBe(original);
  });

  it('leaves history admin-only when the original was deleted before migration and never rebinds on rerun', async () => {
    await participant(original);
    await participant(replacement, later);
    await pg.query('DELETE FROM users WHERE id = $1', [original]);
    await pg.exec(migration);
    expect(await owner()).toBeNull();
    // Even later cleanup/backdated subscriptions cannot initialize ownership.
    await pg.query('UPDATE conversation_participants SET joined_at = $1', [created]);
    await pg.exec(migration);
    expect(await owner()).toBeNull();
    await expect(pg.query('UPDATE booking_conversations SET private_driver_user_id = $1', [replacement])).rejects.toMatchObject({ code: '23514' });
  });

  it('does not guess when creation-time recipients are missing or ambiguous', async () => {
    await participant(original);
    await participant(replacement);
    await pg.exec(migration);
    expect(await owner()).toBeNull();
    await pg.query('DELETE FROM conversation_participants WHERE user_id = $1', [original]);
    await pg.exec(migration);
    expect(await owner()).toBeNull();
  });

  it('requires an owner on new private threads, guards identity and scope, and permits ordinary status updates', async () => {
    await participant(original);
    await pg.exec(migration);
    for (const value of [replacement, null]) {
      await expect(pg.query('UPDATE booking_conversations SET private_driver_user_id = $1', [value])).rejects.toMatchObject({ code: '23514' });
    }
    await expect(pg.query("UPDATE booking_conversations SET channel = 'customer_driver'")).rejects.toMatchObject({ code: '23514' });
    await expect(pg.query('UPDATE booking_conversations SET booking_id = $1', [replacement])).rejects.toMatchObject({ code: '23514' });
    await pg.query("UPDATE booking_conversations SET status = 'closed'");
    expect(await owner()).toBe(original);
    await expect(pg.query("INSERT INTO booking_conversations (id, booking_id, channel) VALUES (gen_random_uuid(), $1, 'admin_driver')", [booking])).rejects.toMatchObject({ code: '23514' });
    await pg.query("INSERT INTO booking_conversations (id, booking_id, channel, private_driver_user_id) VALUES (gen_random_uuid(), $1, 'admin_driver', $2)", [booking, replacement]);
    await pg.query("INSERT INTO booking_conversations (id, booking_id, channel) VALUES (gen_random_uuid(), $1, 'customer_driver')", [booking]);
    await pg.query("INSERT INTO booking_conversations (id, booking_id, channel) VALUES (gen_random_uuid(), NULL, 'admin_driver')");
  });
});
