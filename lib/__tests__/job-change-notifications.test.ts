import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  emails: [] as Array<{ to: string; subject: string; html: string; type: string; sender?: { name: string; address?: string } }>,
  driverPush: vi.fn(),
  customerPush: vi.fn(),
  driverRows: [] as unknown[],
  userRows: [] as unknown[],
}));

vi.mock('@/lib/db', async () => {
  const schema = await import('@/lib/db/schema');
  const select = () => {
    let table: unknown;
    const chain = {
      from: (t: unknown) => { table = t; return chain; },
      where: () => chain,
      limit: async () => (table === schema.drivers ? state.driverRows : state.userRows),
    };
    return chain;
  };
  return { db: { select }, users: schema.users };
});
vi.mock('@/lib/email/resend', () => ({
  createNotificationAndSend: async (input: { to: string; subject: string; html: string; type: string; sender?: { name: string; address?: string } }) => { state.emails.push(input); },
}));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: vi.fn(async () => ({ id: 'n' })) }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerBookingStatus: state.customerPush }));
vi.mock('@/lib/notifications/driver-push', () => ({ notifyDriverStatusUpdate: state.driverPush }));
vi.mock('@/lib/customer-booking-access', () => ({
  buildCustomerBookingTrackingUrl: async () => 'https://isolated.invalid/tracking/REF?accessToken=t',
}));
vi.mock('@/lib/config/site', () => ({ getOutboundUrl: () => 'https://isolated.invalid' }));

const { notifyDriverJobRemoved, notifyIfRescheduled } = await import('@/lib/bookings/job-change-notifications');
const { isRefundOnlyStatus } = await import('@/lib/bookings/admin-status-guards');

const booking = {
  id: 'b1', refNumber: 'TYR-2026-MOVEDAAA', status: 'driver_assigned', userId: null, driverId: 'd1',
  customerName: 'Pat <b>Customer</b>', customerEmail: 'pat@isolated.invalid',
  // 14:00 UK on a summer day (BST) is 13:00 UTC.
  scheduledAt: new Date('2027-07-01T13:00:00Z'), sourceApp: 'tyrerescue',
};

beforeEach(() => {
  vi.clearAllMocks();
  state.emails = [];
  state.driverRows = [{ userId: 'u1' }];
  state.userRows = [{ name: 'Sam Driver', email: 'sam@isolated.invalid' }];
  state.driverPush.mockResolvedValue(true);
  state.customerPush.mockResolvedValue(true);
});

describe('notifyIfRescheduled', () => {
  it('tells the customer and the driver the new time, in UK time', async () => {
    const moved = await notifyIfRescheduled({ booking, updates: { scheduledAt: new Date('2027-07-02T09:00:00Z') } });
    expect(moved).toBe(true);
    expect(state.emails).toHaveLength(1);
    expect(state.emails[0]).toMatchObject({ to: 'pat@isolated.invalid', type: 'booking_rescheduled' });
    expect(state.emails[0].html).toContain('Friday 2 July at 10:00');
    expect(state.emails[0].html).toContain('Thursday 1 July at 14:00');
    expect(state.emails[0].html).not.toContain('<b>Customer</b>');
    expect(state.customerPush).toHaveBeenCalledWith(expect.objectContaining({ title: 'Appointment time changed' }));
    expect(state.driverPush).toHaveBeenCalledWith('d1', booking.refNumber, 'Job time changed', expect.stringContaining('10:00'));
  });

  it('writes to a Kerbside customer as Kerbside Tyres', async () => {
    await notifyIfRescheduled({ booking: { ...booking, sourceApp: 'kerbside_tyres' }, updates: { scheduledAt: new Date('2027-07-02T09:00:00Z') } });
    expect(state.emails[0].sender).toMatchObject({
      name: 'Kerbside Tyres',
      address: undefined,
      backup: { address: 'bookings@notify.kerbsidetyres.uk' },
    });
    expect(state.emails[0].html).toContain('your Kerbside Tyres booking');
    expect(state.emails[0].html).toContain('https://kerbsidetyres.uk/privacy');
  });

  it('keeps writing to everyone else as Tyre Rescue', async () => {
    await notifyIfRescheduled({ booking, updates: { scheduledAt: new Date('2027-07-02T09:00:00Z') } });
    expect(state.emails[0].sender).toEqual({ name: 'Tyre Rescue' });
    expect(state.emails[0].html).toContain('your Tyre Rescue booking');
  });

  it('accepts the new time as an ISO string', async () => {
    expect(await notifyIfRescheduled({ booking, updates: { scheduledAt: '2027-07-02T09:00:00.000Z' } })).toBe(true);
  });

  it('stays quiet when the time did not move or was not edited', async () => {
    expect(await notifyIfRescheduled({ booking, updates: { customerPhone: '07000 000000' } })).toBe(false);
    expect(await notifyIfRescheduled({ booking, updates: { scheduledAt: new Date(booking.scheduledAt) } })).toBe(false);
    expect(await notifyIfRescheduled({ booking, updates: { scheduledAt: null } })).toBe(false);
    expect(state.emails).toHaveLength(0);
    expect(state.driverPush).not.toHaveBeenCalled();
  });

  it('does not write to the customer of a closed booking', async () => {
    for (const status of ['completed', 'cancelled', 'refunded']) {
      expect(await notifyIfRescheduled({ booking: { ...booking, status }, updates: { scheduledAt: new Date('2027-07-02T09:00:00Z') } })).toBe(false);
    }
    expect(state.emails).toHaveLength(0);
  });
});

describe('notifyDriverJobRemoved', () => {
  it('pushes a clear instruction and can email the driver', async () => {
    await notifyDriverJobRemoved({ driverId: 'd1', bookingId: 'b1', refNumber: 'TYR-2026-GONEAAAA', addressLine: '1 Test Street', kind: 'refunded', email: true });
    expect(state.driverPush).toHaveBeenCalledWith('d1', 'TYR-2026-GONEAAAA', 'Job cancelled', expect.stringContaining('Do not attend'));
    expect(state.emails[0]).toMatchObject({ to: 'sam@isolated.invalid', type: 'job-cancelled' });
  });

  it('words a reassignment differently and sends no email unless asked', async () => {
    await notifyDriverJobRemoved({ driverId: 'd1', bookingId: 'b1', refNumber: 'TYR-2026-GONEAAAA', kind: 'reassigned' });
    expect(state.driverPush).toHaveBeenCalledWith('d1', 'TYR-2026-GONEAAAA', 'Job reassigned', expect.stringContaining('another driver'));
    expect(state.emails).toHaveLength(0);
  });

  it('does nothing without a driver and never throws when the push fails', async () => {
    await notifyDriverJobRemoved({ driverId: null, bookingId: 'b1', refNumber: 'R', kind: 'cancelled' });
    expect(state.driverPush).not.toHaveBeenCalled();
    state.driverPush.mockRejectedValueOnce(new Error('isolated: push relay down'));
    await expect(notifyDriverJobRemoved({ driverId: 'd1', bookingId: 'b1', refNumber: 'R', kind: 'cancelled' })).resolves.toBeUndefined();
  });
});

describe('refund-only statuses', () => {
  it('covers every status the refund flow owns and nothing else', () => {
    for (const status of ['cancelled_refund_pending', 'refunded', 'refunded_partial']) expect(isRefundOnlyStatus(status)).toBe(true);
    for (const status of ['paid', 'cancelled', 'completed', 'driver_assigned']) expect(isRefundOnlyStatus(status)).toBe(false);
  });
});
