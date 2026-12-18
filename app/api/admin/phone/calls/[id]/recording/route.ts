import { NextResponse } from 'next/server';
import { requirePhoneAdmin } from '@/lib/phone/admin';
import { callRecordingUrl } from '@/lib/phone/store';
import { vonageVoiceApi } from '@/lib/phone/vonage-api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Plays a call's recording on the panel: Vonage only hands recordings to our application, so the server fetches it. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requirePhoneAdmin();
  if (admin instanceof NextResponse) return admin;
  const { id } = await context.params;
  const url = await callRecordingUrl(id);
  if (!url) return NextResponse.json({ error: 'No recording of this call.' }, { status: 404 });
  try {
    const file = await vonageVoiceApi(admin.config).fetchFile(url);
    return new Response(file.body, {
      headers: {
        'Content-Type': file.headers.get('content-type') ?? 'audio/mpeg',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch {
    return NextResponse.json({ error: 'Could not fetch the recording from Vonage.' }, { status: 502 });
  }
}
