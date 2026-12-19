import { sendAdminOpsPush } from '@/lib/notifications/admin-ops-push';
import { assistantMode } from './assistant';
import { getPhoneConfig } from './config';
import { ringOnTheWay, type UpdateBooking } from './flow';
import { withReceptionistSwitch } from './receptionist-switch';
import { vonageVoiceApi } from './vonage-api';

/**
 * Customers may be rung with updates: the phone line is set up and PHONE_ASSISTANT
 * is on. The app's switch is read later, before the call (callCustomerOnTheWay).
 */
export function onTheWayCallsOn(): boolean {
  try {
    const config = getPhoneConfig();
    return config !== null && assistantMode(config) === 'on';
  } catch {
    return false;
  }
}

/**
 * The driver app set a job en route: the customer is rung to say their fitter
 * is on the way (once the receptionist is on for customers). Never throws.
 * Kept apart from the webhooks so the driver's route loads only what it needs.
 */
export async function callCustomerOnTheWay(booking: UpdateBooking): Promise<void> {
  try {
    const found = getPhoneConfig();
    if (!found) return;
    // Switched off in the app: no update calls either.
    const config = await withReceptionistSwitch(found);
    await ringOnTheWay({
      config,
      api: vonageVoiceApi(config),
      push: sendAdminOpsPush,
      defer: (task) => { void task().catch(() => undefined); },
    }, booking);
  } catch (error) {
    console.error('[phone] update call failed', error instanceof Error ? error.message : 'unknown error');
  }
}
