import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { callRecordingUrl } from '@/lib/phone/store';
import { audioFileResponse, isCallId } from '@/lib/phone/voicemail-audio';
import { vonageVoiceApi } from '@/lib/phone/vonage-api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * Plays a call's recording in the app, as the voicemail route does: Vonage
 * hands recordings only to our application, so the website fetches it and
 * passes it on, in the byte ranges the iPhone's player asks for.
 */
async function serve(request: Request, context: Context, head: boolean): Promise<Response> {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  const url = isCallId(id) ? await callRecordingUrl(id) : null;
  if (!url) return appJson({ error: 'No recording of this call.' }, 404);
  let file: Response;
  try {
    file = await vonageVoiceApi(admin.config).fetchFile(url);
  } catch {
    return appJson({ error: 'Could not fetch the recording from Vonage.' }, 502);
  }
  // Streamed through in the range asked for: a whole call is too big to hold for every request.
  return audioFileResponse(file, request.headers.get('range'), head);
}

export function GET(request: Request, context: Context): Promise<Response> {
  return serve(request, context, false);
}

export function HEAD(request: Request, context: Context): Promise<Response> {
  return serve(request, context, true);
}
