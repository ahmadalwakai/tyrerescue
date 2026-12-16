import { NextResponse } from 'next/server';
import { createPanelUserJwt, PANEL_TOKEN_TTL_SECONDS } from '@/lib/phone/auth';
import { formatUkNumber } from '@/lib/phone/config';
import { requirePhoneAdmin } from '@/lib/phone/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Signs this browser in to Vonage as the panel, so it rings and can dial. */
export async function GET() {
  const admin = await requirePhoneAdmin();
  if (admin instanceof NextResponse) return admin;
  const { config } = admin;
  const token = await createPanelUserJwt(config);
  return NextResponse.json(
    {
      token,
      expiresInSeconds: PANEL_TOKEN_TTL_SECONDS,
      region: 'EU',
      number: formatUkNumber(config.number),
      ringSeconds: config.ringSeconds,
      staff: config.staff.map((member) => ({ id: member.id, label: member.label, rings: member.rings })),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
