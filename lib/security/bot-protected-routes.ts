/**
 * Routes guarded by the invisible browser check (see `bot-check.ts`).
 *
 * The browser only attaches its proof to requests listed here, and a route
 * that checks without being listed fails for every real visitor. So this list
 * is the single source for both sides: `instrumentation-client.ts` reads it in
 * the browser and `bot-check.ts` refuses to check a route that is not on it.
 *
 * Only list routes that are called from our own web pages and nowhere else.
 * The native apps cannot pass the check: `/api/auth/forgot-password` is also
 * called by the driver app, and everything under `/api/mobile/` by the
 * customer app, so those stay off this list.
 *
 * `basic` is the free level. `deepAnalysis` is billed per call; do not switch
 * without the owner's say-so, and keep both sides on the same level.
 */
export const BOT_CHECK_LEVEL = 'basic' as const;

export const BOT_PROTECTED_ROUTES = [
  { path: '/api/auth/register', method: 'POST' },
] as const;

export type BotProtectedPath = (typeof BOT_PROTECTED_ROUTES)[number]['path'];
