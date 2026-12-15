import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as unknown[], fail: false, where: [] as unknown[] }));
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          state.where.push(condition);
          return { groupBy: () => ({ orderBy: async () => { if (state.fail) throw new Error('db down'); return state.rows; } }) };
        },
      }),
    }),
  },
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { GET } from '@/app/api/tyres/size-list/route';

beforeEach(() => { state.rows = []; state.fail = false; state.where = []; });

it('sends the sizes we sell, sizes only, cached at the edge for an hour', async () => {
  state.rows = [{ size: '205/55/R16' }, { size: '235/65/R16C' }, { size: null }, { size: '' }];
  const response = await GET();
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('public, s-maxage=3600, stale-while-revalidate=86400');
  expect(await response.json()).toEqual({ sizes: ['205/55/R16', '235/65/R16C'] });
  expect(state.where).toHaveLength(1);
  // Only sizes the tyre pick can price: on sale, with a price (lib/quick-book-pricing.ts).
  const where = new PgDialect().sqlToQuery(state.where[0] as SQL).sql;
  expect(where).toContain('"available_new" = $1');
  expect(where).toContain('"price_new" is not null');
});

it('sends an empty list, not cached, when the catalogue cannot be read', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  state.fail = true;
  const response = await GET();
  expect(response.status).toBe(500);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ sizes: [] });
});
