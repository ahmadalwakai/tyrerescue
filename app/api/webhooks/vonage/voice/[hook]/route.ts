import { NextResponse } from 'next/server';
import { handleVonageWebhook, VONAGE_HOOKS, type VonageHook } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// A ring leg whose start was unclear is checked again once it would have stopped ringing (up to 65 s).
export const maxDuration = 90;

/** Vonage voice webhooks: answer, event, leg-answer, input, recording, transcription. */
export async function POST(request: Request, context: { params: Promise<{ hook: string }> }) {
  const { hook } = await context.params;
  if (!(VONAGE_HOOKS as readonly string[]).includes(hook)) return new NextResponse(null, { status: 404 });
  return handleVonageWebhook(hook as VonageHook, request);
}
