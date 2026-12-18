import { NextResponse } from 'next/server';
import { handleWhatsAppWebhook, productionWhatsAppDeps, WHATSAPP_HOOKS, type WhatsAppHook } from '@/lib/phone/whatsapp-webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Vonage Messages webhooks for WhatsApp on our number: inbound and status. */
export async function POST(request: Request, context: { params: Promise<{ hook: string }> }) {
  const { hook } = await context.params;
  if (!(WHATSAPP_HOOKS as readonly string[]).includes(hook)) return new NextResponse(null, { status: 404 });
  return handleWhatsAppWebhook(hook as WhatsAppHook, request, productionWhatsAppDeps());
}
