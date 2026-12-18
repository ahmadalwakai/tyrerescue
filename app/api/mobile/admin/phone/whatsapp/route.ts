import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { listConversations } from '@/lib/phone/whatsapp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The WhatsApp inbox for the app: each customer once, newest first. */
export async function GET(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { conversations, unread } = await listConversations();
  return appJson({ number: admin.config.number, unread, conversations });
}
