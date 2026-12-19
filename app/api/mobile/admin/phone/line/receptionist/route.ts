import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { receptionistState, setReceptionistSwitch } from '@/lib/phone/receptionist-switch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The AI receptionist's switch at the top of Phone line (owner, 19 Dec 2026):
 * { on: true } or { on: false }. Only while PHONE_ASSISTANT is on; off there,
 * the app cannot turn it on.
 */
export async function PUT(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { config, userId, adminName } = admin;

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const on = body && typeof body === 'object' ? (body as Record<string, unknown>).on : undefined;
  if (typeof on !== 'boolean') return appJson({ error: 'Send on: true or on: false.' }, 400);

  if ((config.assistant ?? 'test') !== 'on') {
    return appJson({
      error: 'The AI receptionist is switched off on the server, so it cannot be changed from the app.',
      receptionist: receptionistState(config, { value: null, changedAt: null, changedBy: null }),
    }, 409);
  }

  try {
    const saved = await setReceptionistSwitch(on, { userId, name: adminName });
    console.info('[phone] receptionist switched', saved.value);
    return appJson({ receptionist: receptionistState(config, saved) });
  } catch (error) {
    console.error('[phone] receptionist switch not saved', error instanceof Error ? error.message : 'unknown error');
    return appJson({ error: 'Could not save the switch. Try again.' }, 500);
  }
}
