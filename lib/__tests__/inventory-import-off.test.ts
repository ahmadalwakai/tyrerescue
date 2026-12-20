import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ session: null as null | { user: { role: string } } }));
vi.mock('@/lib/auth', () => ({ auth: async () => state.session }));
const db = vi.hoisted(() => ({ touched: false }));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get() { db.touched = true; throw new Error('the switched-off import must not touch the database'); } }) }));

import { POST } from '../../app/api/admin/inventory/import/route';

describe('the web Excel stock import', () => {
  beforeEach(() => { state.session = null; db.touched = false; });

  it('is switched off for admins and points to the Assisted Chat import, without touching stock', async () => {
    state.session = { user: { role: 'admin' } };
    const res = await POST();
    expect(res.status).toBe(410);
    expect((await res.json()).error).toMatch(/Assisted Chat/);
    expect(db.touched).toBe(false);
  });

  it('still refuses anyone who is not an admin', async () => {
    expect((await POST()).status).toBe(401);
    state.session = { user: { role: 'driver' } };
    expect((await POST()).status).toBe(401);
  });
});
