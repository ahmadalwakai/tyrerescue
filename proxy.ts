import { auth } from '@/lib/auth';
import { isAllowedExpoDevOrigin, isLocalNetworkHost } from '@/lib/api/dev-cors';
import { getCanonicalHostForRequestHost, normalizeHost } from '@/lib/config/site';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  normalizeIp,
  checkProxyRateLimit,
  resetProxyRateLimitForTests,
} from '@/lib/security/proxy-rate-limit';
import { getProtectedRouteRoot } from '@/lib/security/protected-routes';

// Re-export for tests that need to clear state between runs.
export { resetProxyRateLimitForTests as _resetProxyRateLimitForTests };

/* ─── noindex prefixes (auth & dashboard) ─── */
const NOINDEX_PREFIXES = [
  '/login', '/register', '/forgot-password', '/reset-password', '/verify-email',
  '/dashboard', '/admin', '/driver',
];

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  /* ─── CORS for Expo web dev apps ─── */
  // Narrowly scoped: only the API surface the app calls, only local/LAN Expo
  // dev origins. Production origins never appear here, so behaviour is unchanged.
  const requestOrigin = request.headers.get('origin');
  const isExpoDevCorsApi =
    pathname.startsWith('/api/mobile/') ||
    pathname.startsWith('/api/stock/') ||
    pathname.startsWith('/api/driver/') ||
    pathname.startsWith('/api/chat/') ||
    pathname === '/api/admin/quotes' ||
    pathname.startsWith('/api/admin/quotes/') ||
    pathname === '/api/admin/quick-book' ||
    pathname.startsWith('/api/admin/quick-book/') ||
    pathname === '/api/admin/bookings' ||
    pathname.startsWith('/api/admin/bookings/') ||
    pathname === '/api/admin/drivers' ||
    pathname.startsWith('/api/admin/drivers/') ||
    pathname.startsWith('/api/admin/vehicle-fitments/') ||
    pathname === '/api/admin/tracking' ||
    pathname === '/api/admin/active-jobs' ||
    pathname.startsWith('/api/admin/active-jobs/') ||
    pathname === '/api/driver/status/available' ||
    pathname === '/api/bookings/validate-location' ||
    pathname === '/api/bookings/quote' ||
    pathname === '/api/bookings/create' ||
    pathname === '/api/bookings/confirm' ||
    pathname === '/api/availability/eligibility' ||
    pathname === '/api/availability/slots' ||
    pathname === '/api/vehicle-lookup' ||
    pathname === '/api/upload/tyre-photo' ||
    pathname.startsWith('/api/tracking/') ||
    (pathname.startsWith('/api/bookings/') && pathname.endsWith('/deposit')) ||
    pathname.startsWith('/api/tyres');
  const allowOrigin =
    isExpoDevCorsApi && isAllowedExpoDevOrigin(requestOrigin)
      ? requestOrigin
      : null;

  if (request.method === 'OPTIONS' && isExpoDevCorsApi && allowOrigin) {
    return new NextResponse(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': allowOrigin,
        Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'Access-Control-Allow-Headers':
          request.headers.get('access-control-request-headers') ||
          'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  function withCors<R extends NextResponse>(res: R): R {
    if (allowOrigin) {
      res.headers.set('Access-Control-Allow-Origin', allowOrigin);
      res.headers.append('Vary', 'Origin');
    }
    return res;
  }

  /* ─── Canonical host + protocol redirect (production only) ─── */
  const host = request.headers.get('host') ?? '';
  const normalizedHost = normalizeHost(host);
  const forwardedProto = request.headers.get('x-forwarded-proto');
  const protocol = (forwardedProto ?? request.nextUrl.protocol.replace(':', '')).toLowerCase();
  const canonicalHost = getCanonicalHostForRequestHost(host);

  const isLocal = isLocalNetworkHost(host);
  const isPreview = host.includes('.vercel.app');

  const needsCanonicalRedirect =
    !isLocal &&
    !isPreview &&
    host.length > 0 &&
    (!canonicalHost || normalizedHost !== canonicalHost || protocol !== 'https');

  if (needsCanonicalRedirect) {
    const destinationHost = canonicalHost ?? 'www.tyrerescue.uk';
    const destination = new URL(
      `https://${destinationHost}${request.nextUrl.pathname}${request.nextUrl.search}`
    );
    return NextResponse.redirect(destination, 308);
  }

  /* ─── CSRF check on mutating API requests ─── */
  const method = request.method;
  if (
    pathname.startsWith('/api/') &&
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
    !pathname.startsWith('/api/stripe/webhook') &&
    !allowOrigin
  ) {
    const origin = request.headers.get('origin');
    const host = request.headers.get('host');
    if (origin && host) {
      try {
        const originHost = new URL(origin).host;
        if (originHost !== host) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
      } catch {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
    }
  }

  /* ─── Rate limiting (per-route, per-IP) ─── */
  const rawIp = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const ip = normalizeIp(rawIp);
  const proxyRl = await checkProxyRateLimit(ip, pathname, request.method);
  if (proxyRl.limited) {
    return NextResponse.json(
      { ok: false, error: 'Too many requests', code: 'RATE_LIMITED' },
      { status: 429, headers: { 'Retry-After': String(proxyRl.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    );
  }

  // Only the signed-in areas are gated. Every other path is public, so a new
  // public page never needs registering here to stay out of the login redirect.
  const protectedRoot = getProtectedRouteRoot(pathname);

  if (!protectedRoot) {
    const response = NextResponse.next();
    if (NOINDEX_PREFIXES.some((p) => pathname.startsWith(p))) {
      response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    }
    return withCors(response);
  }

  // Only protected routes need the session. Resolving it for public pages and
  // API calls ran the JWT callback (a database query for customers) on every
  // request; API routes authorize themselves.
  const session = await auth();
  // Require a real user, not just a truthy session object.
  const isLoggedIn = Boolean(session?.user?.id && session.user.role);
  const userRole = session?.user?.role;

  // Protected routes require authentication
  if (!isLoggedIn) {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('callbackUrl', pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Admin routes
  if (protectedRoot === '/admin') {
    if (userRole !== 'admin') {
      return NextResponse.redirect(new URL('/', request.url));
    }
  }

  // Driver routes
  if (protectedRoot === '/driver') {
    if (userRole !== 'driver' && userRole !== 'admin') {
      return NextResponse.redirect(new URL('/', request.url));
    }
  }

  // Dashboard routes (customer only)
  if (protectedRoot === '/dashboard') {
    if (userRole !== 'customer' && userRole !== 'admin') {
      return NextResponse.redirect(new URL('/', request.url));
    }
  }

  const response = NextResponse.next();
  if (NOINDEX_PREFIXES.some((p) => pathname.startsWith(p))) {
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
  return response;
}

export const config = {
  // The live phone receptionist's WebSocket is checked by its own route and must reach it untouched.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|api/webhooks/vonage/live|.*\\.(?:png|jpg|jpeg|svg|webp|avif)$).*)'],
};
