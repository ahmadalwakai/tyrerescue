import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  admin: true,
  recordingUrl: null as string | null,
  lookedUp: [] as string[],
  fetched: [] as string[],
  fetchFails: false,
  withLength: false,
}));

vi.mock('@/lib/phone/admin', () => ({
  appJson: (body: unknown, status = 200) => NextResponse.json(body, { status }),
  requirePhoneAdmin: async () => (state.admin
    ? { config: { number: '441312877618' } }
    : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })),
  requirePhoneAppAdmin: async () => (state.admin
    ? { config: { number: '441312877618' }, adminName: 'Ahmad', userId: 'u1' }
    : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })),
}));
vi.mock('@/lib/phone/store', () => ({
  callRecordingUrl: async (id: string) => { state.lookedUp.push(id); return state.recordingUrl; },
  // Never the voicemail: this route plays the call's own recording.
  voicemailRecordingUrl: async () => { throw new Error('the call recording route looked up a voicemail'); },
}));
vi.mock('@/lib/phone/vonage-api', () => ({
  vonageVoiceApi: () => ({
    fetchFile: async (url: string) => {
      state.fetched.push(url);
      if (state.fetchFails) throw new Error('vonage 404');
      return new Response(Uint8Array.from({ length: 1000 }, (_, index) => index % 256), {
        headers: state.withLength ? { 'Content-Type': 'audio/mpeg', 'Content-Length': '1000' } : { 'Content-Type': 'audio/mpeg' },
      });
    },
  }),
}));

const { GET, HEAD } = await import('@/app/api/mobile/admin/phone/line/calls/[id]/recording/route');
const panel = await import('@/app/api/admin/phone/calls/[id]/recording/route');

const CALL = '3f2c1a9e-0b7d-4c55-9e21-6a1b2c3d4e5f';
const context = (id = CALL) => ({ params: Promise.resolve({ id }) });
const request = (headers: Record<string, string> = {}, method = 'GET') =>
  new Request(`https://www.tyrerescue.uk/api/mobile/admin/phone/line/calls/${CALL}/recording`, { method, headers: { Authorization: 'Bearer t', ...headers } });

beforeEach(() => {
  state.admin = true;
  state.recordingUrl = 'https://api-eu.vonage.com/v1/files/call-rec';
  state.lookedUp = [];
  state.fetched = [];
  state.fetchFails = false;
  state.withLength = false;
});

describe('playing a call recording in the app', () => {
  it('serves the bytes the iPhone asks for, private and uncached', async () => {
    const response = await GET(request({ Range: 'bytes=0-1' }), context());
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-1/1000');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(state.lookedUp).toEqual([CALL]);
    expect(state.fetched).toEqual(['https://api-eu.vonage.com/v1/files/call-rec']);
    const head = await HEAD(request({}, 'HEAD'), context());
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it('refuses anyone not signed in, before looking anything up', async () => {
    state.admin = false;
    expect((await GET(request(), context())).status).toBe(401);
    expect(state.lookedUp).toEqual([]);
    expect(state.fetched).toEqual([]);
  });

  it('has nothing for a call without a playable recording, or an id that is not a call', async () => {
    state.recordingUrl = null;
    const missing = await GET(request(), context());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'No recording of this call.' });
    state.recordingUrl = 'https://api-eu.vonage.com/v1/files/call-rec';
    expect((await GET(request(), context('not-a-call'))).status).toBe(404);
    expect(state.lookedUp).toEqual([CALL]);
    expect(state.fetched).toEqual([]);
  });

  it('streams the range asked for when Vonage says the size', async () => {
    state.withLength = true;
    const response = await GET(request({ Range: 'bytes=10-19' }), context());
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 10-19/1000');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it('says so when Vonage will not hand the recording over', async () => {
    state.fetchFails = true;
    const response = await GET(request(), context());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Could not fetch the recording from Vonage.' });
  });
});

describe('playing a call recording on the panel', () => {
  const panelRequest = (headers: Record<string, string> = {}) =>
    new Request(`https://www.tyrerescue.uk/api/admin/phone/calls/${CALL}/recording`, { headers });

  it('plays it to a signed-in admin in the ranges the browser asks for, so it can be skipped through', async () => {
    state.withLength = true;
    const whole = await panel.GET(panelRequest(), context());
    expect(whole.status).toBe(200);
    expect(whole.headers.get('Accept-Ranges')).toBe('bytes');
    expect(whole.headers.get('Cache-Control')).toBe('private, no-store');
    expect((await whole.arrayBuffer()).byteLength).toBe(1000);
    const part = await panel.GET(panelRequest({ Range: 'bytes=990-' }), context());
    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe('bytes 990-999/1000');
  });

  it('refuses anyone not signed in, and says when there is nothing or Vonage fails', async () => {
    state.admin = false;
    expect((await panel.GET(panelRequest(), context())).status).toBe(401);
    expect(state.lookedUp).toEqual([]);
    state.admin = true;
    state.recordingUrl = null;
    expect((await panel.GET(panelRequest(), context())).status).toBe(404);
    state.recordingUrl = 'https://api-eu.vonage.com/v1/files/call-rec';
    state.fetchFails = true;
    expect((await panel.GET(panelRequest(), context())).status).toBe(502);
  });
});
