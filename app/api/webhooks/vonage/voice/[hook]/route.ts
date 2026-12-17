import { NextResponse } from 'next/server';
import { handleVonageWebhook, VONAGE_HOOKS, type VonageHook } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// A ring leg whose start was unclear is checked again once it would have stopped ringing (up to 45 s).
// Push to Apple (6 s), ringing (up to 40 s + 2), an Answer still joining (15 s), and
// moving the caller to voicemail (three tries, about 30 s) all fit.
export const maxDuration = 120;

/** Vonage voice webhooks: answer, event, leg-answer, input, recording, transcription. */
export async function POST(request: Request, context: { params: Promise<{ hook: string }> }) {
  const { hook } = await context.params;
  if (!(VONAGE_HOOKS as readonly string[]).includes(hook)) return new NextResponse(null, { status: 404 });
  return handleVonageWebhook(hook as VonageHook, request);
}
