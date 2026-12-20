import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  send: vi.fn(),
  after: vi.fn(),
}));

vi.mock('@/lib/notifications/expo-admin-push', () => ({ sendAdminExpoPushWithResult: state.send }));
vi.mock('next/server', () => ({ after: state.after }));

import { sendAdminOpsPush, sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';

const accepted = { accepted: 2, failed: 0, unavailable: false };

afterEach(() => {
  state.send.mockReset();
  state.after.mockReset();
  vi.restoreAllMocks();
});

describe('operational alerts to the staff iPhones', () => {
  it('goes to the iPhones through the booking alert relay, tagged with its kind', async () => {
    state.send.mockResolvedValue(accepted);

    const result = await sendAdminOpsPush({
      kind: 'stock_watchdog',
      title: 'Stock check: 2 things to look at',
      body: '1 tyre differs between the website and the Stock app.',
    });

    expect(result).toEqual(accepted);
    expect(state.send).toHaveBeenCalledOnce();
    const payload = state.send.mock.calls[0][0];
    expect(payload).toMatchObject({
      title: 'Stock check: 2 things to look at',
      body: '1 tyre differs between the website and the Stock app.',
      data: { type: 'stock_watchdog' },
      platforms: ['ios'],
      channelId: 'booking_updates',
      ttl: 6 * 60 * 60,
    });
    // Sound is left to the sender's default unless the alert is silent.
    expect('sound' in payload).toBe(false);
  });

  it('sends a silent alert without a sound', async () => {
    state.send.mockResolvedValue(accepted);

    await sendAdminOpsPush({ kind: 'cron_failed', title: 'Automatic task failed', body: 'x', silent: true });

    expect(state.send.mock.calls[0][0].sound).toBeNull();
  });

  it('rings a shared location with its own sound, unless the alert is silent', async () => {
    state.send.mockResolvedValue(accepted);

    await sendAdminOpsPush({ kind: 'location_shared', title: 'Customer location received', body: 'b', data: { quickBookingId: 'q-1' } });
    expect(state.send.mock.calls[0][0]).toMatchObject({
      sound: 'location_shared.wav',
      data: { quickBookingId: 'q-1', type: 'location_shared' },
      platforms: ['ios'],
    });

    await sendAdminOpsPush({ kind: 'location_shared', title: 't', body: 'b', silent: true });
    expect(state.send.mock.calls[1][0].sound).toBeNull();
  });

  it("goes only to the admins named, and to every staff iPhone otherwise", async () => {
    state.send.mockResolvedValue(accepted);

    await sendAdminOpsPush({ kind: 'customer_service_choice', title: 't', body: 'b', recipientUserIds: ['admin-1'] });
    expect(state.send.mock.calls[0][0]).toMatchObject({ recipientUserIds: ['admin-1'], platforms: ['ios'] });

    await sendAdminOpsPush({ kind: 'customer_service_choice', title: 't', body: 'b' });
    expect('recipientUserIds' in state.send.mock.calls[1][0]).toBe(false);
  });

  it('keeps extra data but never lets it replace the kind', async () => {
    state.send.mockResolvedValue(accepted);

    await sendAdminOpsPush({
      kind: 'booking_stock_alert',
      title: 't',
      body: 'b',
      data: { refNumber: 'TYR-1', type: 'urgent_booking' },
    });

    expect(state.send.mock.calls[0][0].data).toEqual({ refNumber: 'TYR-1', type: 'booking_stock_alert' });
  });

  it('cuts a long alert to what a lock screen shows, on one line and without splitting a character', async () => {
    state.send.mockResolvedValue(accepted);
    const body = `Line one.\n\nLine two. ${'🛞'.repeat(400)}`;

    await sendAdminOpsPush({ kind: 'stock_watchdog', title: 'T'.repeat(200), body });

    const payload = state.send.mock.calls[0][0];
    expect([...payload.title]).toHaveLength(80);
    expect(payload.title.endsWith('…')).toBe(true);
    expect([...payload.body]).toHaveLength(320);
    expect(payload.body.startsWith('Line one. Line two. 🛞')).toBe(true);
    expect(payload.body.endsWith('🛞…')).toBe(true);
  });

  it('leaves a line in the logs when no phone accepted the alert', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    state.send.mockResolvedValue({ accepted: 0, failed: 0, unavailable: true });

    await sendAdminOpsPush({ kind: 'cron_failed', title: 't', body: 'b' });

    expect(warned).toHaveBeenCalledWith('[admin-ops-push] no phone accepted the alert', { kind: 'cron_failed', failed: 0 });

    warned.mockClear();
    state.send.mockResolvedValue(accepted);
    await sendAdminOpsPush({ kind: 'cron_failed', title: 't', body: 'b' });
    expect(warned).not.toHaveBeenCalled();
  });

  it('never throws when the relay does', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    state.send.mockRejectedValue(new Error('relay down'));

    await expect(sendAdminOpsPush({ kind: 'cron_failed', title: 't', body: 'b' }))
      .resolves.toEqual({ accepted: 0, failed: 0, unavailable: true });
  });
});

describe('sending without making the caller wait', () => {
  it('asks the platform to keep the request alive until the push has gone', async () => {
    let relayAnswers: (result: typeof accepted) => void = () => undefined;
    state.send.mockReturnValue(new Promise((resolve) => { relayAnswers = resolve; }));
    let held: (() => unknown) | undefined;
    state.after.mockImplementation((work: () => unknown) => { held = work; });

    sendAdminOpsPushInBackground({ kind: 'booking_stock_alert', title: 't', body: 'b' });

    // Nothing is sent until the platform runs the deferred work.
    expect(state.send).not.toHaveBeenCalled();
    expect(held).toBeTypeOf('function');

    // What the platform waits on must stay open until the relay has answered:
    // a callback that only starts the push would let the function be frozen.
    const waitedOn = held!();
    expect(waitedOn).toBeInstanceOf(Promise);
    let released = false;
    void (waitedOn as Promise<unknown>).then(() => { released = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.send).toHaveBeenCalledOnce();
    expect(released).toBe(false);

    relayAnswers(accepted);
    await waitedOn;
    expect(released).toBe(true);
  });

  it('still sends outside a request, where the platform hook is not available', async () => {
    state.send.mockResolvedValue(accepted);
    state.after.mockImplementation(() => { throw new Error('`after` was called outside a request scope'); });

    expect(() => sendAdminOpsPushInBackground({ kind: 'cron_failed', title: 't', body: 'b', silent: true })).not.toThrow();

    await vi.waitFor(() => expect(state.send).toHaveBeenCalledOnce());
  });
});
