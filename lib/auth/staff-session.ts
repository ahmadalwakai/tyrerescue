/**
 * Pure staff-session helpers. Kept free of `server-only` and the database so
 * lib/auth.ts can import them statically and stay loadable by the tsx admin
 * and seed scripts (`server-only` only resolves inside the Next.js build).
 */

export type StaffRole = 'admin' | 'driver';

export function isStaffRole(role: unknown): role is StaffRole {
  return role === 'admin' || role === 'driver';
}

/** Tokens issued before staff session versions existed belong to generation zero. */
export function staffSessionGeneration(value: unknown): number | null {
  if (value === undefined) return 0;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}
