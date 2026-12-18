import { NextResponse } from 'next/server';
import { requirePhoneAdmin } from '@/lib/phone/admin';
import { callRecordingUrl } from '@/lib/phone/store';
import { audioFileResponse } from '@/lib/phone/voicemail-audio';
import { vonageVoiceApi } from '@/lib/phone/vonage-api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Plays a call's recording on the panel: Vonage only hands recordings to our
 * application, so the server fetches it and passes it on in the ranges the
 * browser asks for (so a long call can be skipped through).
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAdmin();
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  const url = await callRecordingUrl(id);
  if (!url) return NextResponse.json({ error: 'No recording of this call.' }, { status: 404 });
  let file: Response;
  try {
    file = await vonageVoiceApi(admin.config).fetchFile(url);
  } catch {
    return NextResponse.json({ error: 'Could not fetch the recording from Vonage.' }, { status: 502 });
  }
  return audioFileResponse(file, request.headers.get('range'));
}
