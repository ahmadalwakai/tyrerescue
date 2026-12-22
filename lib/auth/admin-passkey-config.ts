/**
 * Passkey sign-in for the Assisted Chat admin app: fixed values.
 *
 * Env: ADMIN_PASSKEYS_ENABLED ('true' turns the ceremonies on; anything else is off).
 *
 * The relying party id and origin are constants on purpose. This code also
 * serves other hosts, so nothing here may be read from the request, and a
 * passkey only ever works with the id it was created under: changing either
 * value orphans every passkey already saved on a phone.
 */

/** A native iOS passkey request signs the origin "https://" + this id. */
export const ADMIN_PASSKEY_RP_ID = 'www.tyrerescue.uk';
export const ADMIN_PASSKEY_ORIGIN = 'https://www.tyrerescue.uk';

export const ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS = 300;
export const ADMIN_PASSKEY_MAX_PER_USER = 5;
/** Sign-in challenges are handed to anyone who asks, so their number is capped. */
export const ADMIN_PASSKEY_MAX_LIVE_LOGIN_CHALLENGES = 500;

/** Wrong passwords when creating a passkey, counted in the database. */
export const ADMIN_PASSKEY_PASSWORD_MAX_FAILURES = 5;
export const ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS = 15 * 60;

/** Off unless the value is exactly 'true'. */
export function adminPasskeysEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ADMIN_PASSKEYS_ENABLED === 'true';
}
