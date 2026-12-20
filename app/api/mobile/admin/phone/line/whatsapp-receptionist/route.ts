import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { whatsAppReceptionistMode } from '@/lib/phone/whatsapp-receptionist';
import { setWhatsAppSwitch, whatsAppReceptionistState } from '@/lib/phone/whatsapp-switch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The WhatsApp receptionist's switch in Phone line (owner, 20 Dec 2026):
 * { on: true } or { on: false }. Only while WHATSAPP_RECEPTIONIST is not off;
 * off there, the app cannot turn it on.
 */
export async function PUT(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { userId, adminName } = admin;

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const on = body && typeof body === 'object' ? (body as Record<string, unknown>).on : undefined;
  if (typeof on !== 'boolean') return appJson({ error: 'Send on: true or on: false.' }, 400);

  const fromEnv = whatsAppReceptionistMode();
  if (fromEnv === 'off') {
    return appJson({
      error: 'The WhatsApp receptionist is switched off on the server, so it cannot be changed from the app.',
      whatsappReceptionist: whatsAppReceptionistState(fromEnv, { value: null, changedAt: null, changedBy: null }),
    }, 409);
  }

  try {
    const saved = await setWhatsAppSwitch(on, { userId, name: adminName });
    console.info('[whatsapp] receptionist switched', saved.value);
    return appJson({ whatsappReceptionist: whatsAppReceptionistState(fromEnv, saved) });
  } catch (error) {
    // Only the kind of error: a database error's message carries the query and its values.
    console.error('[whatsapp] receptionist switch not saved', error instanceof Error ? error.name : 'unknown');
    return appJson({ error: 'Could not save the switch. Try again.' }, 500);
  }
}
