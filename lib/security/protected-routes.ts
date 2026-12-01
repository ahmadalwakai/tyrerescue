/**
 * Routes that need a signed-in user. Everything else is public.
 *
 * The proxy used to work the other way round (a list of public routes, login
 * for anything else), so every public page added without touching that list
 * sent visitors to /login: /service-areas, /24-hour-tyre-fitting and
 * /driver-download all did, including from paid ad sitelinks.
 */
export const PROTECTED_ROUTE_ROOTS = ['/admin', '/dashboard', '/driver'] as const;

export type ProtectedRouteRoot = (typeof PROTECTED_ROUTE_ROOTS)[number];

/**
 * The protected root a path sits under, or null for a public path. Matches
 * whole segments, so /driver-app and /driver-download are not /driver.
 */
export function getProtectedRouteRoot(pathname: string): ProtectedRouteRoot | null {
  const path = pathname.toLowerCase();
  for (const root of PROTECTED_ROUTE_ROOTS) {
    if (path === root || path.startsWith(`${root}/`)) return root;
  }
  return null;
}
