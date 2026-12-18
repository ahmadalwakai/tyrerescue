import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { vonageVoiceApi } from '@/lib/phone/vonage-api';
import { mediaUrl } from '@/lib/phone/whatsapp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A photo, voice note or file a customer sent on WhatsApp. Vonage hands media
 * only to our application, so the website fetches it and passes it on.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const url = await mediaUrl((await context.params).id);
  if (!url) return appJson({ error: 'Nothing to show for this message.' }, 404);
  let file: Response;
  try {
    file = await vonageVoiceApi(admin.config).fetchFile(url);
  } catch {
    return appJson({ error: 'Could not fetch it from Vonage.' }, 502);
  }
  return new Response(file.body, {
    status: 200,
    headers: {
      'Content-Type': file.headers.get('content-type') ?? 'application/octet-stream',
      ...(file.headers.get('content-length') ? { 'Content-Length': file.headers.get('content-length')! } : {}),
      'Cache-Control': 'private, max-age=3600',
      Vary: 'Authorization, Cookie',
    },
  });
}
