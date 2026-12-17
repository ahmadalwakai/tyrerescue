import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isCallId, requestedRange, voicemailAudioResponse, voicemailContentType } from '@/lib/phone/voicemail-audio';

const state = vi.hoisted(() => ({
  admin: true,
  recordingUrl: null as string | null,
  lookedUp: [] as string[],
  fetched: [] as string[],
  file: null as Response | null,
  fetchFails: false,
}));

vi.mock('@/lib/phone/admin', () => ({
  appJson: (body: unknown, status = 200) => NextResponse.json(body, { status }),
  requirePhoneAppAdmin: async () => (state.admin
    ? { config: { number: '441312877618' }, adminName: 'Ahmad', userId: 'u1' }
    : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })),
}));
vi.mock('@/lib/phone/store', () => ({
  voicemailRecordingUrl: async (id: string) => { state.lookedUp.push(id); return state.recordingUrl; },
}));
vi.mock('@/lib/phone/vonage-api', () => ({
  vonageVoiceApi: () => ({
    fetchFile: async (url: string) => {
      state.fetched.push(url);
      if (state.fetchFails) throw new Error('vonage 404');
      return state.file!;
    },
  }),
}));

const { GET, HEAD } = await import('@/app/api/mobile/admin/phone/line/calls/[id]/voicemail/route');

const CALL = '3f2c1a9e-0b7d-4c55-9e21-6a1b2c3d4e5f';
const AUDIO = Uint8Array.from({ length: 1000 }, (_, index) => index % 256);
const context = (id = CALL) => ({ params: Promise.resolve({ id }) });
const request = (headers: Record<string, string> = {}, method = 'GET') =>
  new Request(`https://www.tyrerescue.uk/api/mobile/admin/phone/line/calls/${CALL}/voicemail`, { method, headers: { Authorization: 'Bearer t', ...headers } });

beforeEach(() => {
  state.admin = true;
  state.recordingUrl = 'https://api-eu.vonage.com/v1/files/abc';
  state.lookedUp = [];
  state.fetched = [];
  state.fetchFails = false;
  state.file = new Response(AUDIO, { headers: { 'Content-Type': 'audio/mpeg' } });
});

describe('the bytes the iPhone asks for', () => {
  it('serves the probe, open and suffix ranges, and the whole file for anything else', () => {
    expect(requestedRange('bytes=0-1', 1000)).toEqual({ start: 0, end: 1 });
    expect(requestedRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(requestedRange('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
    expect(requestedRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    for (const whole of [null, '', 'bytes=-', 'bytes=5-2', 'bytes=0-1,4-5', 'items=0-1']) {
      expect(requestedRange(whole, 1000)).toBeNull();
    }
    expect(requestedRange('bytes=0-1', 0)).toBeNull();
    for (const past of ['bytes=1000-', 'bytes=1000-1200', 'bytes=-0']) {
      expect(requestedRange(past, 1000)).toBe('unsatisfiable');
    }
  });

  it('answers a range past the end with 416 and the real size, and no bytes', async () => {
    for (const head of [false, true]) {
      const response = voicemailAudioResponse(AUDIO, 'audio/mpeg', 'bytes=1000-', head);
      expect(response.status).toBe(416);
      expect(response.headers.get('Content-Range')).toBe('bytes */1000');
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect((await response.arrayBuffer()).byteLength).toBe(0);
    }
  });

  it('labels the recording as audio whatever Vonage sends', () => {
    expect(voicemailContentType('audio/mpeg')).toBe('audio/mpeg');
    expect(voicemailContentType('audio/wav; charset=binary')).toBe('audio/wav');
    for (const other of [null, '', 'application/octet-stream', 'text/html']) expect(voicemailContentType(other)).toBe('audio/mpeg');
  });

  it('takes only call ids the database writes', () => {
    expect(isCallId(CALL)).toBe(true);
    for (const bad of ['', '1', `${CALL}x`, "'; DROP TABLE phone_calls; --", '../etc/passwd']) expect(isCallId(bad)).toBe(false);
  });

  it('answers a range with 206 and exactly those bytes', async () => {
    const response = voicemailAudioResponse(AUDIO, 'audio/mpeg', 'bytes=10-19');
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 10-19/1000');
    expect(response.headers.get('Content-Length')).toBe('10');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });
});

describe('GET /api/mobile/admin/phone/line/calls/[id]/voicemail', () => {
  it('plays the voicemail to a signed-in admin, never cached', async () => {
    const response = await GET(request(), context());
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Content-Length')).toBe('1000');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(AUDIO);
    expect(state.lookedUp).toEqual([CALL]);
    expect(state.fetched).toEqual(['https://api-eu.vonage.com/v1/files/abc']);
  });

  it('answers the iPhone player probe with two bytes', async () => {
    const response = await GET(request({ Range: 'bytes=0-1' }), context());
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-1/1000');
    expect((await response.arrayBuffer()).byteLength).toBe(2);
  });

  it('sends headers only for HEAD', async () => {
    const response = await HEAD(request({}, 'HEAD'), context());
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Length')).toBe('1000');
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  it('refuses anyone not signed in, before looking anything up', async () => {
    state.admin = false;
    expect((await GET(request(), context())).status).toBe(401);
    expect(state.lookedUp).toEqual([]);
    expect(state.fetched).toEqual([]);
  });

  it('says there is no voicemail for a call without one, or an id that is not a call', async () => {
    state.recordingUrl = null;
    expect((await GET(request(), context())).status).toBe(404);
    expect(state.fetched).toEqual([]);
    state.recordingUrl = 'https://api-eu.vonage.com/v1/files/abc';
    expect((await GET(request(), context('not-a-call'))).status).toBe(404);
    expect(state.lookedUp).toEqual([CALL]);
  });

  it('says so when Vonage will not hand the recording over', async () => {
    state.fetchFails = true;
    const response = await GET(request(), context());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Could not fetch the recording from Vonage.' });
  });
});
