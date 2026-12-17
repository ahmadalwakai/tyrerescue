import { NextResponse } from 'next/server';
import { createStaffUserJwt, STAFF_TOKEN_TTL_SECONDS, staffUserName } from '@/lib/phone/auth';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { vonageVoiceApi } from '@/lib/phone/vonage-api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Vonage users this server instance has already made sure of. */
const ensured = new Set<string>();

/**
 * Signs this iPhone in to Vonage as the admin using it, to answer a call or
 * dial out. Their Vonage user is made the first time.
 */
export async function POST(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { config, userId, adminName } = admin;
  const user = staffUserName(userId);
  if (!ensured.has(user)) {
    try {
      await vonageVoiceApi(config).ensureUser(user, adminName);
      ensured.add(user);
    } catch (error) {
      // Still hand out the sign-in: if the user is really missing, the iPhone's
      // sign-in fails and says so; a passing hiccup here must not cost the call.
      console.error('[phone] could not make sure of the Vonage user', error instanceof Error ? error.message : 'unknown');
    }
  }
  return appJson({
    token: await createStaffUserJwt(config, userId),
    user,
    expiresInSeconds: STAFF_TOKEN_TTL_SECONDS,
    region: 'EU',
  });
}
