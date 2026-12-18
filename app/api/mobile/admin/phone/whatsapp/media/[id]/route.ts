import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { voicemailAudioResponse } from '@/lib/phone/voicemail-audio';
import { vonageVoiceApi } from '@/lib/phone/vonage-api';
import { copyMedia, mediaUrl, savedMedia, servedType } from '@/lib/phone/whatsapp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * A photo, voice note or file a customer sent on WhatsApp: our copy, or, if we
 * have none yet, Vonage's (which it keeps 48 hours), copied on the way. Served
 * in the byte ranges the iPhone's player asks for, and only ever as a photo,
 * audio, video or PDF: anything else is a download that cannot run on our site.
 */
async function serve(request: Request, context: Context, head: boolean): Promise<Response> {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  let media = await savedMedia(id);
  if (!media) {
    const url = await mediaUrl(id);
    if (!url) return appJson({ error: 'Nothing to show for this message.' }, 404);
    try {
      media = await copyMedia((link) => vonageVoiceApi(admin.config).fetchFile(link), id, url);
    } catch {
      return appJson({ error: 'Could not fetch it from Vonage. It keeps files for 48 hours.' }, 502);
    }
    if (!media) return appJson({ error: 'That file is too big to show here.' }, 413);
  }
  const { type, download } = servedType(media.contentType);
  const bytes = new Uint8Array(media.bytes);
  const response = voicemailAudioResponse(bytes, type, request.headers.get('range'), head);
  response.headers.set('Cache-Control', 'private, max-age=3600');
  response.headers.set('Vary', 'Authorization, Cookie');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
  if (download) response.headers.set('Content-Disposition', 'attachment');
  return response;
}

export function GET(request: Request, context: Context): Promise<Response> {
  return serve(request, context, false);
}

export function HEAD(request: Request, context: Context): Promise<Response> {
  return serve(request, context, true);
}
