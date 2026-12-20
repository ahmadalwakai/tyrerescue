import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { formatUkNumber } from '@/lib/phone/config';
import { currentReceptionistState } from '@/lib/phone/receptionist-switch';
import { phoneLineSummary, ringableAppDevices } from '@/lib/phone/store';
import { voipPushConfigured } from '@/lib/phone/voip-push';
import { whatsAppReceptionistMode } from '@/lib/phone/whatsapp-receptionist';
import { currentWhatsAppReceptionistState } from '@/lib/phone/whatsapp-switch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** What the app's phone screen needs: the line, who calls can be passed to, and whether this admin's iPhones ring. */
export async function GET(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const { config, userId } = admin;
  const [mine, summary, receptionist, whatsappReceptionist] = await Promise.all([
    ringableAppDevices(userId), phoneLineSummary(), currentReceptionistState(config),
    currentWhatsAppReceptionistState(whatsAppReceptionistMode()),
  ]);
  return appJson({
    number: formatUkNumber(config.number),
    numberE164: `+${config.number}`,
    ringSeconds: config.ringSeconds,
    iphoneRingingReady: voipPushConfigured(),
    myRingingDevices: mine.length,
    ...summary,
    staff: config.staff.map((member) => ({ id: member.id, label: member.label })),
    receptionist,
    whatsappReceptionist,
  });
}
