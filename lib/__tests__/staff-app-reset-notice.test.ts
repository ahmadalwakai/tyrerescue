import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());

vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: send }));
vi.mock('@/lib/config/site', () => ({ getOutboundUrl: () => 'https://example.invalid' }));

import { isStaffRole, sendStaffAppResetNotice } from '@/lib/auth/staff-in-customer-apps';

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ success: true });
});

describe('staff in the customer apps', () => {
  it.each([
    ['admin', true], ['driver', true], ['customer', false], ['deleted_customer', false], [null, false],
  ])('counts %j as staff: %s', (role, staff) => {
    expect(isStaffRole(role)).toBe(staff);
  });

  it('emails the staff address the website page, and no reset link', async () => {
    const sent = await sendStaffAppResetNotice({ id: 'staff-id', email: 'staff@isolated.invalid', name: 'Sam <b>' });

    expect(sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const email = send.mock.calls[0][0];
    expect(email).toMatchObject({ to: 'staff@isolated.invalid', type: 'staff-app-reset-notice', userId: 'staff-id' });
    expect(email.html).toContain('href="https://example.invalid/forgot-password"');
    expect(email.html).not.toContain('/reset-password/');
    expect(email.html).toContain('Sam &lt;b&gt;');
    expect(email.html).not.toContain('Sam <b>');
  });

  it('reports a failed send', async () => {
    send.mockResolvedValue({ success: false });

    expect(await sendStaffAppResetNotice({ id: 'staff-id', email: 'staff@isolated.invalid', name: '' })).toBe(false);
    expect(send.mock.calls[0][0].html).toContain('Hi there,');
  });
});
