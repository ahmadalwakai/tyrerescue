import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getCustomerMobileUser } from '../_lib';
import { CustomerAddressError } from '@/lib/customer-addresses';
import { checkRateLimit, getClientIp, rateLimitedResponse } from '@/lib/security';

export const response = (body: unknown, status = 200) => NextResponse.json(body, {
  status, headers: { 'Cache-Control': 'private, no-store' },
});
export const addressIdSchema = z.string().uuid().transform(value => value.toLowerCase());
const plainText = (min: number, max: number) => z.string().trim().min(min).max(max).regex(/^[^\u0000-\u001f\u007f]+$/);
export const addressSchema = z.object({
  label: plainText(1, 40), addressLine: plainText(5, 500),
  lat: z.number().finite().min(-90).max(90), lng: z.number().finite().min(-180).max(180),
}).strict();
export const createSchema = addressSchema.extend({ id: addressIdSchema }).strict();

export async function authorize(request: Request, mutation = false) {
  if (!/^Bearer \S+$/.test(request.headers.get('authorization') || '')) return response({ error: 'Sign in to manage saved addresses.' }, 401);
  const ipLimit = await checkRateLimit(`customer-addresses-ip:${getClientIp(request)}`, { limit: 120, windowMs: 60_000 });
  if (!ipLimit.ok) return rateLimitedResponse(ipLimit);
  const user = await getCustomerMobileUser(request);
  if (!user || user.role !== 'customer') return response({ error: 'Sign in to manage saved addresses.' }, 401);
  const userLimit = await checkRateLimit(`customer-addresses-${mutation ? 'write' : 'read'}:${user.id}`, { limit: mutation ? 30 : 60, windowMs: 60_000 });
  return userLimit.ok ? user : rateLimitedResponse(userLimit);
}

export async function readBody(request: Request): Promise<unknown> {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) throw new CustomerAddressError('Send address details as JSON.', 415);
  const maxBytes = 8192;
  if (Number(request.headers.get('content-length')) > maxBytes) throw new CustomerAddressError('Address details are too large.', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new CustomerAddressError('Enter valid address details.', 400);
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new CustomerAddressError('Address details are too large.', 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new CustomerAddressError('Enter valid address details.', 400); }
}

export function failure(error: unknown) {
  return error instanceof CustomerAddressError ? response({ error: error.message }, error.status)
    : response({ error: 'Unable to access saved addresses. Please try again.' }, 503);
}
