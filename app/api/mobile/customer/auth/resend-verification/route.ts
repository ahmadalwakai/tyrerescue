import { NextResponse } from 'next/server';
import { getCustomerMobileUser, sendCustomerVerification } from '../../_lib';
import { checkRateLimit, getClientIp, rateLimitedResponse } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const response = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });

/** The recipient is always the authenticated customer's stored email address. */
export async function POST(request: Request) {
  if (!/^Bearer \S+$/.test(request.headers.get('authorization') ?? '')) {
    return response({ error: 'Unauthorized' }, 401);
  }
  try {
    const user = await getCustomerMobileUser(request);
    if (!user || user.role !== 'customer') return response({ error: 'Unauthorized' }, 401);
    let body: unknown;
    try { body = await request.json(); } catch { return response({ error: 'Send an empty verification request.' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
      return response({ error: 'Send an empty verification request.' }, 400);
    }
    if (user.emailVerified === true) {
      return response({ success: true, alreadyVerified: true, message: 'Your email is already verified.' });
    }
    for (const [key, limit, windowMs] of [
      [`register:customer-verification:ip:${getClientIp(request)}`, 10, 3_600_000],
      [`register:customer-verification:hour:${user.id}`, 5, 3_600_000],
      [`register:customer-verification:minute:${user.id}`, 1, 60_000],
    ] as const) {
      const result = await checkRateLimit(key, { limit, windowMs });
      if (!result.ok) return rateLimitedResponse(result);
    }
    const sent = await sendCustomerVerification(user, { includeWelcome: false });
    if (!sent) return response({ error: 'We could not send your verification email. Please try again later.' }, 503);
    return response({ success: true, message: 'Verification email sent. Check your inbox and spam folder.' });
  } catch {
    return response({ error: 'We could not send your verification email. Please try again later.' }, 503);
  }
}
