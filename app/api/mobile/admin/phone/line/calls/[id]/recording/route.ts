import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { callRecordingUrl } from '@/lib/phone/store';
import { isCallId, voicemailAudioResponse, voicemailContentType } from '@/lib/phone/voicemail-audio';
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
  let bytes: Uint8Array<ArrayBuffer>;
  let contentType: string;
  try {
    const file = await vonageVoiceApi(admin.config).fetchFile(url);
    contentType = voicemailContentType(file.headers.get('content-type'));
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return appJson({ error: 'Could not fetch the recording from Vonage.' }, 502);
  }
  return voicemailAudioResponse(bytes, contentType, request.headers.get('range'), head);
}

export function GET(request: Request, context: Context): Promise<Response> {
  return serve(request, context, false);
}

export function HEAD(request: Request, context: Context): Promise<Response> {
  return serve(request, context, true);
}
