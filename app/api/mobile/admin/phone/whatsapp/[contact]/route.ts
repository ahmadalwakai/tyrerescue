import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { contactNumber, openThread, sendReply, vonageMessagesApi } from '@/lib/phone/whatsapp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ contact: string }> };

/** One customer's WhatsApp messages; opening them marks what they sent as read. */
export async function GET(request: Request, context: Context) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const contact = contactNumber((await context.params).contact);
  if (!contact) return appJson({ error: 'Not a WhatsApp number.' }, 400);
  return appJson(await openThread(contact));
}

/** A staff member's reply, sent from our number. */
export async function POST(request: Request, context: Context) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const contact = contactNumber((await context.params).contact);
  if (!contact) return appJson({ error: 'Not a WhatsApp number.' }, 400);
  const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
  const result = await sendReply(admin.config, vonageMessagesApi(admin.config), contact, body?.text, { userId: admin.userId, name: admin.adminName });
  if (!result.ok) return appJson({ error: result.error }, result.status);
  return appJson({ message: result.message });
}
