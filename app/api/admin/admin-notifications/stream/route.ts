// app/api/admin/admin-notifications/stream/route.ts

import { NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { addSSEListener } from '@/lib/notifications';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** How often an open stream re-checks that its admin is still signed in. */
const ACCESS_RECHECK_MS = 30_000;

export async function GET(req: NextRequest) {
  let adminId: string;
  let sessionVersion: number | undefined;
  try {
    const session = await requireAdmin();
    adminId = session.user.id;
    sessionVersion = session.user.sessionVersion;
  } catch (error) {
    if (error instanceof Error && error.message.includes('Forbidden')) {
      return new Response('Admin access required', { status: 403 });
    }
    return new Response('Unauthorized', { status: 401 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(': connected\n\n'));

      const unsubscribe = addSSEListener((event) => {
        try {
          const data = JSON.stringify(event);
          controller.enqueue(
            encoder.encode(`event: notification\ndata: ${data}\n\n`)
          );
        } catch {
          unsubscribe();
        }
      });

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      };

      // The sign-in check above runs once. A suspension or password change
      // must also end a stream that is already open; the reconnect is then
      // refused by requireAdmin.
      const keepalive = setInterval(async () => {
        try {
          const { currentStaffAccount } = await import('@/lib/auth/staff-access');
          if (!await currentStaffAccount(adminId, 'admin', sessionVersion)) {
            close();
            return;
          }
        } catch {
          // A database blip keeps the stream, as the session check does.
        }
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'));
        } catch {
          close();
        }
      }, ACCESS_RECHECK_MS);

      req.signal.addEventListener('abort', close);
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
