import { upgradeWebSocket } from '@vercel/functions';
import { NextResponse } from 'next/server';
import { getPhoneConfig } from '@/lib/phone/config';
import { warmVoice } from '@/lib/phone/live/local-voice';
import { checkLiveSocket, liveParts, runLiveCall } from '@/lib/phone/live/socket';
import { withReceptionistSwitch } from '@/lib/phone/receptionist-switch';
import { productionDeps } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// The caller decides when a live conversation ends: it is only wrapped up at eleven and a half
// minutes, and Vonage ends the socket at 790 s. 800 s is the Pro plan's limit.
export const maxDuration = 800;

/** The live AI receptionist: Vonage opens this WebSocket and streams the caller's audio both ways. */
export async function GET(request: Request) {
  const config = getPhoneConfig();
  const parts = liveParts();
  if (!config || !parts) return new NextResponse(null, { status: 503 });
  const check = await checkLiveSocket(config, request);
  if ('status' in check) return new NextResponse(null, { status: check.status });
  // The connection to our voice opens now, so the greeting does not wait for it.
  warmVoice(parts.speak);
  // The socket outlives the request: work after a write runs in the background, not in after().
  const deps = {
    ...productionDeps(await withReceptionistSwitch(config)),
    defer: (task: () => Promise<void>) => {
      task().catch((error: unknown) => {
        console.error('[phone] live background step failed', error instanceof Error ? error.message : 'unknown error');
      });
    },
  };
  return upgradeWebSocket((socket) => {
    runLiveCall(socket, deps, check.callId, parts, check.caller);
  }, { maxPayload: 64 * 1024 });
}
