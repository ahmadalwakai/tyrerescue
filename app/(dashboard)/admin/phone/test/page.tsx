import { requireAdmin } from '@/lib/auth';
import { getPhoneConfig, formatUkNumber } from '@/lib/phone/config';
import { phoneLineSummary, ringableAppDevices } from '@/lib/phone/store';
import { voipPushConfigured } from '@/lib/phone/voip-push';
import { PhoneTestClient, type PhoneTestStatus } from './PhoneTestClient';

export const dynamic = 'force-dynamic';

/** The main line's number: customers call and WhatsApp it, so test calls are real calls. */
const TEST_NUMBER = '441312877618';

export default async function PhoneTestPage() {
  const session = await requireAdmin();
  const config = getPhoneConfig();
  let summary: Awaited<ReturnType<typeof phoneLineSummary>> | null = null;
  let myDevices: number | null = null;
  try {
    [summary, myDevices] = await Promise.all([
      phoneLineSummary(),
      ringableAppDevices(session.user.id).then((devices) => devices.length),
    ]);
  } catch {
    // The phone tables are not there yet: the page still shows the number.
  }
  const status: PhoneTestStatus = {
    number: formatUkNumber(config?.number ?? TEST_NUMBER),
    numberE164: `+${config?.number ?? TEST_NUMBER}`,
    websiteReady: Boolean(config),
    iphoneRingingReady: voipPushConfigured(),
    ringSeconds: config?.ringSeconds ?? 25,
    appDevices: summary?.appDevices ?? null,
    myDevices,
    lastCallAt: summary?.lastCallAt ?? null,
    callsToday: summary?.callsToday ?? null,
  };
  return <PhoneTestClient status={status} />;
}
