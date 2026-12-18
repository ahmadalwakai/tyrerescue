import { upgradeWebSocket } from '@vercel/functions';
import { NextResponse } from 'next/server';
import { getPhoneConfig } from '@/lib/phone/config';
import { checkLiveSocket, liveParts, runLiveCall } from '@/lib/phone/live/socket';
import { productionDeps } from '@/lib/phone/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// A live conversation is wrapped up at three and a half minutes; Vonage ends the socket at 330 s.
export const maxDuration = 300;

/** The live AI receptionist: Vonage opens this WebSocket and streams the caller's audio both ways. */
export async function GET(request: Request) {
  const config = getPhoneConfig();
  const parts = liveParts();
  if (!config || !parts) return new NextResponse(null, { status: 503 });
  const check = await checkLiveSocket(config, request);
  if ('status' in check) return new NextResponse(null, { status: check.status });
  // The socket outlives the request: work after a write runs in the background, not in after().
  const deps = {
    ...productionDeps(config),
    defer: (task: () => Promise<void>) => {
      task().catch((error: unknown) => {
        console.error('[phone] live background step failed', error instanceof Error ? error.message : 'unknown error');
      });
    },
  };
  return upgradeWebSocket((socket) => {
    runLiveCall(socket, deps, check.callId, parts);
  }, { maxPayload: 64 * 1024 });
}
