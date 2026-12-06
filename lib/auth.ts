// IMPORTANT: this side-effect import must run before NextAuth() is called so
// it can sanitize AUTH_URL / NEXTAUTH_URL in production. Without it, a stale
// `NEXTAUTH_URL=http://localhost:3002` in Vercel env would make Google OAuth
// redirect real users to localhost.
import '@/lib/config/auth-url-guard';

import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';
import { db, users, accounts, drivers } from '@/lib/db';
import { errors as joseErrors } from 'jose';
import { signMobileToken, verifySignedMobileToken } from './auth/mobile-token';
import { decideGoogleSignIn } from './auth/google-link';
import { isStaffRole, staffSessionGeneration } from './auth/staff-session';
import { eq, and, isNull, sql } from 'drizzle-orm';
import {
  hashPassword as hashPasswordValue,
  verifyPassword as verifyPasswordValue,
} from './password-hashing';

// Extend NextAuth types
declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      email: string;
      name: string;
      role: 'customer' | 'driver' | 'admin';
      sessionVersion?: number;
    };
  }

  interface User {
    id: string;
    email: string;
    name: string;
    role: 'customer' | 'driver' | 'admin';
    sessionVersion?: number;
  }
}

function customerVersion(value: unknown): number | null {
  // Tokens issued before account controls existed belong to generation zero.
  if (value === undefined) return 0;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}

async function currentCustomer(id: string, version: unknown) {
  const expected = customerVersion(version);
  if (expected === null) return null;
  const [customer] = await db.select({ id: users.id, name: users.name, email: users.email,
    sessionVersion: users.customerSessionVersion }).from(users)
    .where(and(eq(users.id, id), eq(users.role, 'customer'), isNull(users.customerSuspendedAt),
      eq(users.customerSessionVersion, expected))).limit(1);
  return customer ?? null;
}

async function linkGoogleIdentity(user: typeof users.$inferSelect, providerAccountId: string, type: string) {
  // Lock the account while linking so a concurrent email change or suspension
  // cannot leave behind a fresh link to the old identity after its cleanup.
  const result = await db.execute<{ id: string }>(sql`
    WITH eligible AS MATERIALIZED (
      SELECT id FROM users WHERE id = ${user.id}::uuid AND email = ${user.email}
        AND role = 'customer' AND customer_suspended_at IS NULL
        AND customer_session_version = ${user.customerSessionVersion}
      FOR UPDATE
    ) INSERT INTO accounts (user_id, type, provider, provider_account_id)
      SELECT id, ${type}, 'google', ${providerAccountId} FROM eligible
      WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE provider = 'google'
        AND provider_account_id = ${providerAccountId} AND user_id <> eligible.id)
      RETURNING id
  `);
  return result.rows.length > 0;
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  secret: process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET,
  trustHost: true,
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    }),
    Credentials({
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const email = credentials.email as string;
        const password = credentials.password as string;

        const [user] = await db
          .select()
          .from(users)
          .where(eq(users.email, email.toLowerCase()))
          .limit(1);

        if (!user || !user.passwordHash || !['customer', 'driver', 'admin'].includes(user.role)
          || (user.role === 'customer' && user.customerSuspendedAt)
          || (user.role !== 'customer' && user.staffSuspendedAt)) {
          return null;
        }

        const isValidPassword = await verifyPasswordValue(password, user.passwordHash);

        if (!isValidPassword) {
          return null;
        }

        if (!user.emailVerified) {
          throw new Error('Please verify your email address');
        }

        // Verify against the generation captured alongside the password hash.
        // A concurrent reset, suspension or forced sign-out cannot issue a
        // fresh-generation session for credentials checked before that action.
        if (user.role === 'customer') {
          const [unchanged] = await db.select({ id: users.id }).from(users).where(and(
            eq(users.id, user.id), eq(users.role, 'customer'), isNull(users.customerSuspendedAt),
            eq(users.customerSessionVersion, user.customerSessionVersion),
            eq(users.passwordHash, user.passwordHash), eq(users.email, user.email), eq(users.emailVerified, true),
          )).limit(1);
          if (!unchanged) return null;
        } else {
          const [unchanged] = await db.select({ id: users.id }).from(users).where(and(
            eq(users.id, user.id), eq(users.role, user.role), isNull(users.staffSuspendedAt),
            eq(users.staffSessionVersion, user.staffSessionVersion),
            eq(users.passwordHash, user.passwordHash), eq(users.email, user.email), eq(users.emailVerified, true),
          )).limit(1);
          if (!unchanged) return null;
        }

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role as 'customer' | 'driver' | 'admin',
          sessionVersion: user.role === 'customer' ? user.customerSessionVersion : user.staffSessionVersion,
        };
      },
    }),
  ],
  session: {
    strategy: 'jwt',
    maxAge: 7 * 24 * 60 * 60, // 7 days
  },
  pages: {
    signIn: '/login',
    error: '/login',
  },
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider !== 'google') return true;

      const email = user.email?.toLowerCase();
      if (!email) return false;

      const [existing] = await db
        .select()
        .from(users)
        .where(eq(users.email, email))
        .limit(1);

      if (existing && (!['customer', 'driver', 'admin'].includes(existing.role)
        || (existing.role === 'customer' && existing.customerSuspendedAt)
        || (existing.role !== 'customer' && existing.staffSuspendedAt))) return false;
      // Resolve an existing provider identity before considering email linking.
      // It must never be silently reassigned to a different customer by email.
      const [providerLink] = await db.select({ userId: accounts.userId }).from(accounts)
        .where(and(eq(accounts.provider, 'google'), eq(accounts.providerAccountId, account.providerAccountId))).limit(1);
      if (providerLink && providerLink.userId !== existing?.id) return false;

      const [linked] = existing
        ? await db
            .select({ providerAccountId: accounts.providerAccountId })
            .from(accounts)
            .where(and(eq(accounts.provider, 'google'), eq(accounts.userId, existing.id)))
            .limit(1)
        : [];

      const decision = decideGoogleSignIn({
        emailVerifiedByGoogle: profile?.email_verified === true,
        existingUser: existing ?? null,
        linkedGoogleAccountId: linked?.providerAccountId ?? null,
        providerAccountId: account.providerAccountId,
      });
      if (decision === 'deny') return false;
      let authenticated = existing;
      if (decision === 'create') {
        [authenticated] = await db.insert(users).values({ email, name: user.name ?? email.split('@')[0],
          role: 'customer', emailVerified: true }).returning();
      }
      if (!authenticated) return false;
      if (decision === 'link' || decision === 'create') {
        if (!await linkGoogleIdentity(authenticated, account.providerAccountId, account.type ?? 'oauth')) return false;
      }
      // Pin the identity and version accepted by this actual sign-in. The JWT
      // callback never re-resolves an old email into another customer account.
      user.id = authenticated.id;
      user.email = authenticated.email;
      user.name = authenticated.name;
      user.role = authenticated.role as 'customer' | 'driver' | 'admin';
      user.sessionVersion = authenticated.role === 'customer' ? authenticated.customerSessionVersion : authenticated.staffSessionVersion;
      return true;
    },
    async jwt({ token, user, account }) {
      if (user && (account?.provider === 'credentials' || account?.provider === 'google')) {
        if (account.provider === 'google') {
          const [linked] = await db.select({ id: accounts.id }).from(accounts)
            .where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'google'),
              eq(accounts.providerAccountId, account.providerAccountId))).limit(1);
          if (!linked) return null;
        }
        token.id = user.id;
        token.email = user.email;
        token.name = user.name;
        token.role = user.role;
        token.sessionVersion = user.sessionVersion;
      }
      if (token.role === 'customer') {
        if (typeof token.id !== 'string') return null;
        const customer = await currentCustomer(token.id, token.sessionVersion);
        if (!customer) return null;
        token.email = customer.email;
        token.name = customer.name;
        // This is the validated existing generation, never the latest DB
        // version assigned to a rolling/renewed session after revocation.
        token.sessionVersion = customer.sessionVersion;
      } else if (isStaffRole(token.role)) {
        if (typeof token.id !== 'string') return null;
        // Loaded on demand like the device-session modules: staff-access is
        // server-only, and lib/auth must stay importable by the tsx scripts.
        const { currentStaffAccount } = await import('./auth/staff-access');
        let staff: Awaited<ReturnType<typeof currentStaffAccount>>;
        try {
          staff = await currentStaffAccount(token.id, token.role, token.sessionVersion);
        } catch (error) {
          // Any error here clears the session cookie. A database outage must
          // not sign every admin and driver out, so only a confirmed
          // suspension, role change or newer session generation ends it.
          console.error('[auth] staff session check unavailable', error instanceof Error ? error.message : error);
          return token;
        }
        if (!staff) return null;
        token.email = staff.email;
        token.name = staff.name;
        token.sessionVersion = staff.sessionVersion;
      }
      return token;
    },
    async session({ session, token }) {
      if (token) {
        session.user.id = token.id as string;
        session.user.email = token.email as string;
        session.user.name = token.name as string;
        session.user.role = token.role as 'customer' | 'driver' | 'admin';
        if (token.role === 'customer') session.user.sessionVersion = customerVersion(token.sessionVersion) ?? undefined;
        else if (isStaffRole(token.role)) session.user.sessionVersion = staffSessionGeneration(token.sessionVersion) ?? undefined;
      }
      return session;
    },
  },
});

// Helper functions for role-based access control
export async function requireAuth() {
  const session = await auth();
  if (!session) {
    throw new Error('Unauthorized');
  }
  return session;
}

export async function requireAdmin() {
  const session = await requireAuth();
  if (session.user.role !== 'admin') {
    throw new Error('Forbidden: Admin access required');
  }
  return session;
}

export async function requireDriver() {
  const session = await requireAuth();
  if (session.user.role !== 'driver') {
    throw new Error('Forbidden: Driver access required');
  }
  return session;
}

export async function requireDriverOrAdmin() {
  const session = await requireAuth();
  if (session.user.role !== 'driver' && session.user.role !== 'admin') {
    throw new Error('Forbidden: Driver or Admin access required');
  }
  return session;
}

// Password hashing utility
export async function hashPassword(password: string): Promise<string> {
  return hashPasswordValue(password);
}

// Verify password utility
export async function verifyPassword(
  password: string,
  hashedPassword: string
): Promise<boolean> {
  return verifyPasswordValue(password, hashedPassword);
}

// ── Mobile JWT helpers ──

export { signMobileToken };

export async function verifyMobileToken(token: string) {
  if (token.startsWith('dcs_v1.')) {
    const { verifyDriverDeviceSession } = await import('./auth/driver-device-sessions');
    return verifyDriverDeviceSession(token);
  }
  if (token.startsWith('acs_v1.')) {
    const { verifyAdminDeviceSession } = await import('./auth/admin-device-sessions');
    return verifyAdminDeviceSession(token);
  }
  const payload = await verifySignedMobileToken(token);

  if (payload.role === 'customer') {
    const customer = await currentCustomer(payload.id, payload.sessionVersion);
    if (!customer) throw new joseErrors.JWTInvalid('Customer account or session is no longer active');
    return { ...payload, ...customer };
  }

  // A signed token stays valid for 7 days, so re-check staff accounts on every
  // use: removing the admin/driver role (or the driver record) must lock the
  // app out immediately, as it already does for device-session tokens.
  // A revoked account is a JOSE error (callers answer 401); a database
  // failure propagates unchanged so callers answer 5xx, never a false 401.
  if (payload.role === 'driver') {
    const { getCurrentDriverSessionUser, DriverDeviceSessionUnauthorizedError } = await import('./auth/driver-device-sessions');
    const sessionVersion = staffSessionGeneration(payload.sessionVersion);
    if (sessionVersion === null) throw new joseErrors.JWTInvalid('Driver session is no longer active');
    try {
      return await getCurrentDriverSessionUser(payload.id, payload.driverId, { sessionVersion });
    } catch (error) {
      if (error instanceof DriverDeviceSessionUnauthorizedError) throw new joseErrors.JWTInvalid('Driver account is no longer active');
      throw error;
    }
  }
  if (payload.role === 'admin') {
    // Suspension, a password change or reset moves the staff session
    // generation on, ending every signed admin token issued before it.
    const { currentStaffAccount } = await import('./auth/staff-access');
    const admin = await currentStaffAccount(payload.id, 'admin', payload.sessionVersion);
    if (!admin || admin.emailVerified !== true) throw new joseErrors.JWTInvalid('Admin account is no longer active');
  }
  return payload;
}

/** True for an invalid/revoked credential; false for infrastructure failures. */
async function isMobileAuthRejection(error: unknown): Promise<boolean> {
  if (error instanceof joseErrors.JOSEError) return true;
  const [{ DriverDeviceSessionUnauthorizedError }, { AdminDeviceSessionUnauthorizedError }] = await Promise.all([
    import('./auth/driver-device-sessions'),
    import('./auth/admin-device-sessions'),
  ]);
  return error instanceof DriverDeviceSessionUnauthorizedError || error instanceof AdminDeviceSessionUnauthorizedError;
}

/** General auth helper that works for both web sessions and mobile Bearer tokens (any role) */
export async function authMobile(request?: Request) {
  // Try Bearer token first (mobile)
  if (request) {
    const authHeader = request.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      let payload: Awaited<ReturnType<typeof verifyMobileToken>>;
      try {
        payload = await verifyMobileToken(token);
      } catch (error) {
        if (await isMobileAuthRejection(error)) return null;
        throw error;
      }
      return { user: { id: payload.id, email: payload.email, name: payload.name, role: payload.role as 'customer' | 'driver' | 'admin',
        ...(payload.role === 'customer' ? { sessionVersion: customerVersion((payload as { sessionVersion?: number }).sessionVersion) ?? undefined } : {}) } };
    }
  }
  // Fall back to web session
  const session = await auth();
  if (session?.user.role === 'customer') {
    const customer = await currentCustomer(session.user.id, session.user.sessionVersion);
    if (!customer) return null;
    return { ...session, user: { ...session.user, ...customer } };
  }
  return session;
}

/** Auth helper that works for both web sessions and mobile Bearer tokens (driver only) */
export async function requireDriverMobile(request?: Request) {
  // Try Bearer token first (mobile)
  if (request) {
    const authHeader = request.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      try {
        const payload = await verifyMobileToken(token);
        if (payload.role !== 'driver') throw new Error('Forbidden');
        if (!payload.driverId) throw new Error('Unauthorized');
        return {
          user: {
            id: payload.id,
            email: payload.email,
            name: payload.name,
            role: 'driver' as const,
          },
          driverId: payload.driverId,
        };
      } catch {
        throw new Error('Unauthorized');
      }
    }
  }

  // Fall back to web session
  const session = await requireDriver();
  const [driver] = await db
    .select({ id: drivers.id })
    .from(drivers)
    .where(eq(drivers.userId, session.user.id))
    .limit(1);
  if (!driver) throw new Error('Driver record not found');
  return { user: session.user, driverId: driver.id };
}

/** Auth helper that works for web session and mobile Bearer tokens (admin only) */
export async function requireAdminMobile(request?: Request) {
  // Try Bearer token first (mobile)
  if (request) {
    const authHeader = request.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      try {
        const payload = await verifyMobileToken(token);
        if (payload.role !== 'admin') throw new Error('Forbidden');
        return {
          user: {
            id: payload.id,
            email: payload.email,
            name: payload.name,
            role: 'admin' as const,
          },
        };
      } catch {
        throw new Error('Unauthorized');
      }
    }
  }

  // Fall back to web session
  const session = await requireAdmin();
  return { user: session.user };
}
