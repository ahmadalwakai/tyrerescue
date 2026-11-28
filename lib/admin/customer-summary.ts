import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { users } from '@/lib/db/schema';

export interface RegisteredCustomerStats {
  customers: number;
  verifiedCustomers: number;
  unverifiedCustomers: number;
  customersToday: number;
  customersLast7Days: number;
  customersLast30Days: number;
}

export interface RegisteredCustomerSummary {
  checkedAt: string;
  stats: RegisteredCustomerStats;
}

type CountRow = Record<keyof RegisteredCustomerStats, number | string>;

function count(value: unknown): number {
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) {
    throw new Error('Invalid customer count response');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('Invalid customer count response');
  return parsed;
}

/** Accounts in this database, across web/app registration. Visitors, devices,
 * guest bookings, staff and deleted_customer tombstones are not customers. */
export async function readRegisteredCustomerSummary(now = new Date()): Promise<RegisteredCustomerSummary> {
  const checkedAt = now.toISOString();
  const result = await db.execute<CountRow>(sql`
    WITH snapshot AS (SELECT ${checkedAt}::timestamptz AS checked_at)
    SELECT
      COUNT(*) AS "customers",
      COUNT(*) FILTER (WHERE ${users.emailVerified} IS TRUE) AS "verifiedCustomers",
      COUNT(*) FILTER (WHERE ${users.emailVerified} IS NOT TRUE) AS "unverifiedCustomers",
      COUNT(*) FILTER (WHERE ${users.createdAt} >=
        (date_trunc('day', snapshot.checked_at AT TIME ZONE 'Europe/London') AT TIME ZONE 'Europe/London')
        AND ${users.createdAt} <= snapshot.checked_at) AS "customersToday",
      COUNT(*) FILTER (WHERE ${users.createdAt} >= snapshot.checked_at - INTERVAL '168 hours'
        AND ${users.createdAt} <= snapshot.checked_at) AS "customersLast7Days",
      COUNT(*) FILTER (WHERE ${users.createdAt} >= snapshot.checked_at - INTERVAL '720 hours'
        AND ${users.createdAt} <= snapshot.checked_at) AS "customersLast30Days"
    FROM ${users}, snapshot
    WHERE ${users.role} = 'customer'
  `);
  const row = result.rows[0];
  // An empty table still produces one aggregate row with zeroes. Missing or
  // malformed results must fail instead of looking like zero registrations.
  return {
    checkedAt,
    stats: {
      customers: count(row?.customers),
      verifiedCustomers: count(row?.verifiedCustomers),
      unverifiedCustomers: count(row?.unverifiedCustomers),
      customersToday: count(row?.customersToday),
      customersLast7Days: count(row?.customersLast7Days),
      customersLast30Days: count(row?.customersLast30Days),
    },
  };
}
