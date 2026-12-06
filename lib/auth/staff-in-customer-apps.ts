import { getOutboundUrl } from '@/lib/config/site';
import { createNotificationAndSend } from '@/lib/email/resend';
import { staffAppResetNotice } from '@/lib/email/templates/staff-app-reset-notice';

/** Staff and drivers share the users table with customers, but the customer
 * apps (the Tyre Rescue app and SlipVault) cannot sign them in. */
export function isStaffRole(role: string | null | undefined): boolean {
  return role === 'admin' || role === 'driver';
}

export const STAFF_ACCOUNT_MESSAGE =
  'This email is used for a Tyre Rescue staff account, which cannot sign in here. Create an account with a different email.';

/** In place of a reset link from a customer app. A staff password changed
 * there still could not sign in, and looked like a reset that failed. */
export async function sendStaffAppResetNotice(user: { id: string; email: string; name: string }): Promise<boolean> {
  const email = staffAppResetNotice({
    name: user.name || 'there',
    forgotPasswordUrl: `${getOutboundUrl()}/forgot-password`,
  });
  const result = await createNotificationAndSend({
    to: user.email,
    ...email,
    type: 'staff-app-reset-notice',
    userId: user.id,
  });
  return result.success;
}
