import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';

export const customerListQuerySchema = z.object({
  search: z.string().trim().max(200).default(''),
  verification: z.enum(['all', 'verified', 'unverified']).default('all'),
  status: z.enum(['all', 'active', 'suspended']).default('all'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(25),
});

export const customerProfilePatchSchema = z.object({
  name: z.string().trim().min(2, 'Enter the customer’s full name.').max(255),
  phone: z.string().trim().max(20).refine(
    (value) => !value || (/^[+\d\s().-]{5,20}$/.test(value) && value.replace(/\D/g, '').length >= 5),
    'Enter a valid phone number.',
  ).nullable().transform((value) => value || null),
  expectedUpdatedAt: z.iso.datetime().nullable(),
}).strict();

export interface ManagedCustomer {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  emailVerified: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  status: 'active' | 'suspended';
  suspendedAt: string | null;
  suspensionReason: string | null;
  sessionVersion: number;
  pendingEmail: string | null;
  pendingEmailExpiresAt: string | null;
}

export interface ManagedCustomerListItem extends ManagedCustomer {
  bookingCount: number;
  lastBookingAt: string | null;
}

export interface ManagedCustomerBooking {
  id: string;
  refNumber: string;
  status: string;
  serviceType: string;
  bookingType: string;
  totalAmount: string;
  scheduledAt: string | null;
  createdAt: string | null;
}

export class CustomerManagementError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'CustomerManagementError';
  }
}

// Preserve PostgreSQL microseconds: updatedAt is also an optimistic concurrency
// token and must never be round-tripped through a JavaScript Date.
export function isoTimestamp(column: SQL): SQL {
  return sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export function customerJson(alias: string): SQL {
  const column = (name: string) => sql`${sql.identifier(alias)}.${sql.identifier(name)}`;
  const pending = sql`FROM customer_email_changes ec WHERE ec.user_id = ${column('id')}
    AND ec.used_at IS NULL AND ec.expires_at > now()
    AND lower(ec.previous_email) = lower(${column('email')})
    AND ec.session_version = ${column('customer_session_version')}
    ORDER BY ec.created_at DESC, ec.id DESC LIMIT 1`;
  return sql`jsonb_build_object(
    'id', ${column('id')}, 'name', ${column('name')}, 'email', ${column('email')},
    'phone', ${column('phone')}, 'emailVerified', ${column('email_verified')} IS TRUE,
    'createdAt', ${isoTimestamp(column('created_at'))},
    'updatedAt', ${isoTimestamp(column('updated_at'))},
    'status', CASE WHEN ${column('customer_suspended_at')} IS NULL THEN 'active' ELSE 'suspended' END,
    'suspendedAt', ${isoTimestamp(column('customer_suspended_at'))},
    'suspensionReason', ${column('customer_suspension_reason')},
    'sessionVersion', ${column('customer_session_version')},
    'pendingEmail', (SELECT ec.new_email ${pending}),
    'pendingEmailExpiresAt', (SELECT ${isoTimestamp(sql`ec.expires_at`)} ${pending})
  )`;
}

export async function listManagedCustomers(query: z.infer<typeof customerListQuerySchema>) {
  // Search is a literal substring, including user-entered %, _ and backslashes.
  const pattern = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`;
  const search = query.search
    ? sql`AND (u.name ILIKE ${pattern} OR u.email ILIKE ${pattern} OR u.phone ILIKE ${pattern})`
    : sql``;
  const verification = query.verification === 'verified'
    ? sql`AND u.email_verified IS TRUE`
    : query.verification === 'unverified' ? sql`AND u.email_verified IS NOT TRUE` : sql``;
  const status = query.status === 'active' ? sql`AND u.customer_suspended_at IS NULL`
    : query.status === 'suspended' ? sql`AND u.customer_suspended_at IS NOT NULL` : sql``;
  const result = await db.execute<{ customers: ManagedCustomerListItem[]; total: string }>(sql`
    WITH filtered AS (
      SELECT u.id, u.name, u.email, u.phone, u.email_verified, u.created_at, u.updated_at,
        u.customer_session_version, u.customer_suspended_at, u.customer_suspension_reason
      FROM users u WHERE u.role = 'customer' ${search} ${verification} ${status}
    ), page AS (
      SELECT * FROM filtered ORDER BY created_at DESC NULLS LAST, id DESC
      LIMIT ${query.perPage} OFFSET ${(query.page - 1) * query.perPage}
    )
    SELECT (SELECT count(*)::text FROM filtered) AS total,
      COALESCE((SELECT jsonb_agg(
        ${customerJson('p')} || jsonb_build_object(
          'bookingCount', (SELECT count(*) FROM bookings b WHERE b.user_id = p.id),
          'lastBookingAt', (SELECT ${isoTimestamp(sql`max(b.created_at)`)} FROM bookings b WHERE b.user_id = p.id)
        ) ORDER BY p.created_at DESC NULLS LAST, p.id DESC
      ) FROM page p), '[]'::jsonb) AS customers
  `);
  const row = result.rows[0];
  if (!row || !Array.isArray(row.customers)) throw new Error('Customer list unavailable');
  const total = Number(row.total);
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('Customer count unavailable');
  return { customers: row.customers, total, page: query.page, perPage: query.perPage, totalPages: Math.max(1, Math.ceil(total / query.perPage)) };
}

export async function readManagedCustomer(id: string) {
  const result = await db.execute<{
    customer: ManagedCustomer;
    bookings: ManagedCustomerBooking[];
    stats: { totalBookings: number };
  }>(sql`
    SELECT ${customerJson('u')} AS customer,
      jsonb_build_object('totalBookings', (SELECT count(*) FROM bookings b WHERE b.user_id = u.id)) AS stats,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', recent.id, 'refNumber', recent.ref_number, 'status', recent.status,
        'serviceType', recent.service_type, 'bookingType', recent.booking_type,
        'totalAmount', recent.total_amount::text,
        'scheduledAt', ${isoTimestamp(sql`recent.scheduled_at`)},
        'createdAt', ${isoTimestamp(sql`recent.created_at`)}
      ) ORDER BY recent.created_at DESC NULLS LAST, recent.id DESC)
      FROM (SELECT b.id, b.ref_number, b.status, b.service_type, b.booking_type,
        b.total_amount, b.scheduled_at, b.created_at FROM bookings b
        WHERE b.user_id = u.id ORDER BY b.created_at DESC NULLS LAST, b.id DESC LIMIT 20) recent
      ), '[]'::jsonb) AS bookings
    FROM users u WHERE u.id = ${id}::uuid AND u.role = 'customer'
  `);
  const detail = result.rows[0];
  if (!detail) throw new CustomerManagementError(404, 'Customer not found.');
  return detail;
}

export async function updateManagedCustomer(
  id: string,
  input: z.infer<typeof customerProfilePatchSchema>,
  actorId: string,
  request: Request,
) {
  // Neon HTTP does not support interactive transactions. The account edit and
  // its audit record therefore share a single atomic SQL statement. Both role
  // and the exact read version are checked while the customer row is locked.
  const result = await db.execute<{ authorized: boolean; exists: boolean; customer: ManagedCustomer | null }>(sql`
    WITH actor AS MATERIALIZED (
      SELECT id FROM users WHERE id = ${actorId}::uuid AND role = 'admin' AND email_verified IS TRUE
    ), previous AS MATERIALIZED (
      SELECT u.id, u.name, u.phone, u.updated_at FROM users u
      WHERE u.id = ${id}::uuid AND u.role = 'customer' AND EXISTS (SELECT 1 FROM actor)
      FOR UPDATE
    ), updated AS (
      UPDATE users u SET name = ${input.name}, phone = ${input.phone}, updated_at = clock_timestamp()
      FROM previous p WHERE u.id = p.id AND u.role = 'customer'
        AND p.updated_at IS NOT DISTINCT FROM ${input.expectedUpdatedAt}::timestamptz
      RETURNING u.*
    ), audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, before_json, after_json, user_agent)
      SELECT ${actorId}::uuid, 'admin', 'customer', changed.id, 'customer_profile_updated',
        jsonb_build_object('name', p.name, 'phone', p.phone),
        jsonb_build_object('name', changed.name, 'phone', changed.phone),
        ${request.headers.get('user-agent')?.slice(0, 500) ?? null}
      FROM updated changed JOIN previous p ON p.id = changed.id
    )
    SELECT EXISTS (SELECT 1 FROM actor) AS authorized,
      EXISTS (SELECT 1 FROM previous) AS exists,
      (SELECT ${customerJson('changed')} FROM updated changed) AS customer
  `);
  const row = result.rows[0];
  if (!row) throw new Error('Customer update unavailable');
  if (!row.authorized) throw new CustomerManagementError(401, 'Unauthorized');
  if (!row.exists) throw new CustomerManagementError(404, 'Customer not found.');
  if (!row.customer) throw new CustomerManagementError(409, 'This customer was updated elsewhere. Reload their details before saving.');
  return { customer: row.customer };
}
