import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';

export interface CustomerAddressInput {
  label: string;
  addressLine: string;
  lat: number;
  lng: number;
}

export interface CustomerSavedAddress extends CustomerAddressInput {
  id: string;
  createdAt: string;
  updatedAt: string;
}

type AddressRow = CustomerAddressInput & { id: string; createdAt: Date | string; updatedAt: Date | string };
const columns = sql`a.id, a.label, a.address_line AS "addressLine", a.lat, a.lng,
  a.created_at AS "createdAt", a.updated_at AS "updatedAt"`;
const serialize = (row: AddressRow): CustomerSavedAddress => ({
  id: row.id, label: row.label, addressLine: row.addressLine, lat: row.lat, lng: row.lng,
  createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
});

export class CustomerAddressError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'CustomerAddressError'; }
}

export async function listCustomerAddresses(userId: string): Promise<CustomerSavedAddress[]> {
  const result = await db.execute(sql`SELECT ${columns} FROM customer_saved_addresses a
    INNER JOIN users u ON u.id = a.user_id AND u.role = 'customer'
    WHERE a.user_id = ${userId}::uuid ORDER BY a.created_at DESC, a.id`);
  return (result.rows as unknown as AddressRow[]).map(serialize);
}

async function ownAddress(userId: string, id: string): Promise<CustomerSavedAddress | null> {
  const result = await db.execute(sql`SELECT ${columns} FROM customer_saved_addresses a
    INNER JOIN users u ON u.id = a.user_id AND u.role = 'customer'
    WHERE a.user_id = ${userId}::uuid AND a.id = ${id}::uuid`);
  const row = result.rows[0] as unknown as AddressRow | undefined;
  return row ? serialize(row) : null;
}

function sameInput(address: CustomerSavedAddress, input: CustomerAddressInput) {
  return address.label === input.label && address.addressLine === input.addressLine
    && address.lat === input.lat && address.lng === input.lng;
}

export async function createCustomerAddress(userId: string, id: string, input: CustomerAddressInput): Promise<CustomerSavedAddress> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await ownAddress(userId, id);
    if (existing) {
      if (!sameInput(existing, input)) throw new CustomerAddressError('This saved address has changed. Refresh your addresses before editing it.', 409);
      return existing;
    }
    // Slot uniqueness provides the capacity invariant without relying on a
    // transaction snapshot after a waited row lock (unsupported by Neon HTTP).
    // The owner lock also serializes insertion against account anonymization.
    const result = await db.execute(sql`WITH owner AS MATERIALIZED (
      SELECT id FROM users WHERE id = ${userId}::uuid AND role = 'customer' FOR UPDATE
    ), available AS (
      SELECT candidate.slot FROM generate_series(1, 20) AS candidate(slot)
      WHERE NOT EXISTS (SELECT 1 FROM customer_saved_addresses a
        WHERE a.user_id = ${userId}::uuid AND a.slot = candidate.slot)
      ORDER BY candidate.slot LIMIT 1
    ), inserted AS (
      INSERT INTO customer_saved_addresses AS a (id, user_id, slot, label, address_line, lat, lng)
      SELECT ${id}::uuid, owner.id, available.slot, ${input.label}, ${input.addressLine}, ${input.lat}, ${input.lng}
      FROM owner CROSS JOIN available ON CONFLICT DO NOTHING
      RETURNING ${columns}
    ) SELECT * FROM inserted`);
    if (result.rows[0]) return serialize(result.rows[0] as unknown as AddressRow);
  }
  const existing = await ownAddress(userId, id);
  if (existing && sameInput(existing, input)) return existing;
  const addresses = await listCustomerAddresses(userId);
  throw new CustomerAddressError(addresses.length >= 20
    ? 'You can save up to 20 addresses. Remove one before adding another.'
    : 'Unable to save this address right now. Refresh and try again.', 409);
}

export async function updateCustomerAddress(userId: string, id: string, input: CustomerAddressInput): Promise<CustomerSavedAddress> {
  const result = await db.execute(sql`UPDATE customer_saved_addresses a SET label = ${input.label},
    address_line = ${input.addressLine}, lat = ${input.lat}, lng = ${input.lng}, updated_at = NOW()
    WHERE a.id = ${id}::uuid AND a.user_id = ${userId}::uuid
      AND EXISTS (SELECT 1 FROM users WHERE id = ${userId}::uuid AND role = 'customer')
    RETURNING ${columns}`);
  if (!result.rows[0]) throw new CustomerAddressError('Saved address not found. Refresh your addresses and try again.', 404);
  return serialize(result.rows[0] as unknown as AddressRow);
}

export async function deleteCustomerAddress(userId: string, id: string): Promise<void> {
  // Repeated deletion is safe and gives no information about another owner's ID.
  await db.execute(sql`DELETE FROM customer_saved_addresses a
    WHERE a.id = ${id}::uuid AND a.user_id = ${userId}::uuid
      AND EXISTS (SELECT 1 FROM users WHERE id = ${userId}::uuid AND role = 'customer')`);
}
