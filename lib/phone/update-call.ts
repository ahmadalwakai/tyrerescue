import { sendAdminOpsPush } from '@/lib/notifications/admin-ops-push';
import { assistantMode } from './assistant';
import { getPhoneConfig } from './config';
import { ringOnTheWay, type UpdateBooking } from './flow';
import { vonageVoiceApi } from './vonage-api';

/** Customers are rung with updates: the phone line is set up and its receptionist is on for customers. */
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
    const config = getPhoneConfig();
    if (!config) return;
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
