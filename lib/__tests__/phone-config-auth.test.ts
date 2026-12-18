import { createHash, generateKeyPairSync } from 'node:crypto';
import { SignJWT, importSPKI, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { createAppJwt, createPanelUserJwt, verifyVonageWebhook } from '@/lib/phone/auth';
import {
  formatUkNumber, getPhoneConfig, isDiallableUkNumber, isOurWebhookQuery, isVonageApiUrl, normaliseUkNumber,
  parseRingSeconds, parseStaff, webhookUrl, type PhoneConfig,
  DEFAULT_TEAM_CONTACT, parseTeamContact,
} from '@/lib/phone/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUTBOUND_NOTICE_PATH, VOICEMAIL_TONE_PATH, spokenNumber, voicemailNcco } from '@/lib/phone/ncco';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const APP_ID = '11111111-2222-3333-4444-555555555555';
const SECRET = 'test-signature-secret-0123456789';

const env = {
  VONAGE_APPLICATION_ID: APP_ID,
  VONAGE_PRIVATE_KEY: privateKey.replace(/\n/g, '\\n'),
  VONAGE_SIGNATURE_SECRET: SECRET,
  VONAGE_NUMBER: '441312877618',
  PHONE_STAFF: 'Ahmad=07700 900123, Sam=+447700900456, Bad=0909 879 0000',
  PHONE_RING_STAFF: 'ahmad',
} as unknown as NodeJS.ProcessEnv;

function config(): PhoneConfig {
  const value = getPhoneConfig(env);
  if (!value) throw new Error('config');
  return value;
}

async function vonageToken(claims: Record<string, unknown>, iat = Math.floor(Date.now() / 1000), secret = SECRET) {
  return new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(iat)
    .sign(new TextEncoder().encode(secret));
}

describe('phone numbers', () => {
  it('normalises UK numbers and refuses the rest', () => {
    expect(normaliseUkNumber('07700 900123')).toBe('447700900123');
    expect(normaliseUkNumber('+44 (0131) 287-7618'.replace('(0131)', '131'))).toBe('441312877618');
    expect(normaliseUkNumber('00447700900123')).toBe('447700900123');
    expect(normaliseUkNumber('447700900123')).toBe('447700900123');
    expect(normaliseUkNumber('+33612345678')).toBeNull();
    expect(normaliseUkNumber('Unknown')).toBeNull();
    expect(normaliseUkNumber('')).toBeNull();
  });

  it('dials landlines, mobiles and freephone only', () => {
    for (const ok of ['441312877618', '442079460000', '443330152519', '447700900123', '448001234567']) {
      expect(isDiallableUkNumber(ok)).toBe(true);
    }
    for (const no of ['449098790000', '448712345678', '447012345678', '447612345678', '445012345678', '33612345678']) {
      expect(isDiallableUkNumber(no)).toBe(false);
    }
  });

  it('groups numbers the way people write them', () => {
    expect(formatUkNumber('441312877618')).toBe('0131 287 7618');
    expect(formatUkNumber('442079460000')).toBe('020 7946 0000');
    expect(formatUkNumber('443330152519')).toBe('0333 015 2519');
    expect(formatUkNumber('447700900123')).toBe('07700 900123');
    expect(formatUkNumber('441292123456')).toBe('01292 123456');
    expect(spokenNumber('447700900123')).toBe('0 7 7 0 0, 9 0 0 1 2 3');
    expect(spokenNumber(null)).toBe('an unknown number');
  });
});

describe('phone config', () => {
  it('is off until every required value is set', () => {
    expect(getPhoneConfig({} as NodeJS.ProcessEnv)).toBeNull();
    expect(getPhoneConfig({ ...env, VONAGE_SIGNATURE_SECRET: 'short' } as NodeJS.ProcessEnv)).toBeNull();
    expect(getPhoneConfig({ ...env, VONAGE_NUMBER: '+33612345678' } as NodeJS.ProcessEnv)).toBeNull();
    const value = config();
    expect(value.privateKey).toContain('\n');
    expect(value.apiBase).toBe('https://api-eu.vonage.com');
    expect(value.baseUrl).toBe('https://www.tyrerescue.uk');
    expect(value.ringSeconds).toBe(25);
  });

  it('reads the staff list and who rings', () => {
    expect(config().staff).toEqual([
      { id: 'ahmad', label: 'Ahmad', number: '447700900123', rings: true },
      { id: 'sam', label: 'Sam', number: '447700900456', rings: false },
    ]);
    expect(parseStaff('A=07700900123', undefined)[0].rings).toBe(false);
    expect(parseStaff('A=07700900123', 'all')[0].rings).toBe(true);
    expect(parseStaff('A=07700900123', 'none')[0].rings).toBe(false);
    expect(parseStaff('A=07700900123, A=07700900124', 'all').map((s) => s.id)).toEqual(['a', 'a-2']);
    expect(parseRingSeconds('5')).toBe(10);
    expect(parseRingSeconds('500')).toBe(40);
  });

  it('builds webhook urls and only trusts Vonage hosts', () => {
    const url = new URL(webhookUrl(config(), 'input', { call: 'c1', staff: 'ahmad' }));
    expect(`${url.origin}${url.pathname}`).toBe('https://www.tyrerescue.uk/api/webhooks/vonage/voice/input');
    const signedQuery = Object.fromEntries(url.searchParams.entries());
    expect(signedQuery).toMatchObject({ call: 'c1', staff: 'ahmad' });
    expect(signedQuery.sig).toMatch(/^[\w-]{32}$/);
    // The query is ours only as we signed it: not altered, not moved to another hook, not unsigned.
    expect(isOurWebhookQuery(config(), 'input', signedQuery)).toBe(true);
    expect(isOurWebhookQuery(config(), 'input', { ...signedQuery, staff: 'sam' })).toBe(false);
    expect(isOurWebhookQuery(config(), 'leg-answer', signedQuery)).toBe(false);
    expect(isOurWebhookQuery(config(), 'input', { call: 'c1', staff: 'ahmad' })).toBe(false);
    expect(isOurWebhookQuery({ signatureSecret: 'another-secret-0123456789' }, 'input', signedQuery)).toBe(false);
    // The application's own answer and event urls carry no query.
    expect(isOurWebhookQuery(config(), 'answer', {})).toBe(true);
    expect(webhookUrl(config(), 'answer')).toBe('https://www.tyrerescue.uk/api/webhooks/vonage/voice/answer');
    expect(isVonageApiUrl('https://api.nexmo.com/v1/files/abc')).toBe(true);
    expect(isVonageApiUrl('https://api-eu-3.vonage.com/v1/files/abc')).toBe(true);
    expect(isVonageApiUrl('http://api.nexmo.com/v1/files/abc')).toBe(false);
    expect(isVonageApiUrl('https://api.nexmo.com.evil.example/v1/files')).toBe(false);
    expect(isVonageApiUrl('https://example.com/x')).toBe(false);
  });

  it('records voicemail with a transcript, both reported back for this call', () => {
    const [, , record] = voicemailNcco(config(), 'call-1');
    expect(record).toMatchObject({ action: 'record', format: 'mp3' });
    expect(JSON.stringify(record)).toContain('recording?call=call-1');
    expect(JSON.stringify(record)).toContain('transcription?call=call-1');
  });

  it('plays our tone before the recording starts, so no message begins with a beep', () => {
    const ncco = voicemailNcco(config(), 'call-1');
    expect(ncco.map((step) => step.action)).toEqual(['talk', 'stream', 'record', 'talk']);
    expect(ncco[1]).toEqual({ action: 'stream', streamUrl: ['https://www.tyrerescue.uk/audio/voicemail-tone.wav'] });
    // Vonage's own beep would be inside the recording.
    expect(ncco[2].beepStart).toBe(false);
  });

  it('ships the notice a customer we call hears, as the NCCO Vonage fetches', () => {
    const ncco = JSON.parse(readFileSync(join(process.cwd(), 'public', OUTBOUND_NOTICE_PATH), 'utf8'));
    expect(ncco).toEqual([{
      action: 'talk',
      text: 'This call may be recorded for training and monitoring purposes.',
      language: 'en-GB',
      style: 0,
    }]);
  });

  it('ships the tone as the 16-bit WAV a stream step can play', () => {
    const wav = readFileSync(join(process.cwd(), 'public', VOICEMAIL_TONE_PATH));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt16LE(34)).toBe(16); // bits per sample
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    const seconds = wav.readUInt32LE(40) / wav.readUInt32LE(28);
    expect(seconds).toBeGreaterThan(0.3);
    expect(seconds).toBeLessThan(1);
    expect(wav.length).toBe(44 + wav.readUInt32LE(40));
  });
});

describe('tokens', () => {
  it('signs API and panel tokens with the application key', async () => {
    const key = await importSPKI(publicKey, 'RS256');
    const app = await jwtVerify(await createAppJwt(config()), key);
    expect(app.payload.application_id).toBe(APP_ID);
    expect(app.payload.sub).toBeUndefined();
    const panel = await jwtVerify(await createPanelUserJwt(config()), key);
    expect(panel.payload.sub).toBe('office');
    expect(Object.keys((panel.payload.acl as { paths: object }).paths)).toContain('/*/legs/**');
    expect(Number(panel.payload.exp) - Number(panel.payload.iat)).toBe(8 * 60 * 60);
  });

  it('accepts only webhooks Vonage signed for this body', async () => {
    const body = JSON.stringify({ uuid: 'leg-1', status: 'ringing' });
    const hash = createHash('sha256').update(body).digest('hex');
    const good = await vonageToken({ application_id: APP_ID, payload_hash: hash, iss: 'Vonage' });
    expect(await verifyVonageWebhook(config(), `Bearer ${good}`, body)).toBe('ok');
    expect(await verifyVonageWebhook(config(), null, body)).toBe('missing');
    expect(await verifyVonageWebhook(config(), 'Basic abc', body)).toBe('missing');
    expect(await verifyVonageWebhook(config(), `Bearer ${good}`, `${body} `)).toBe('invalid');
    const forged = await vonageToken({ application_id: APP_ID, payload_hash: hash }, undefined, 'another-secret-0123456789');
    expect(await verifyVonageWebhook(config(), `Bearer ${forged}`, body)).toBe('invalid');
    const otherApp = await vonageToken({ application_id: '99999999-2222-3333-4444-555555555555', payload_hash: hash });
    expect(await verifyVonageWebhook(config(), `Bearer ${otherApp}`, body)).toBe('invalid');
    const stale = await vonageToken({ application_id: APP_ID, payload_hash: hash }, Math.floor(Date.now() / 1000) - 3600);
    expect(await verifyVonageWebhook(config(), `Bearer ${stale}`, body)).toBe('invalid');
    // A token that does not vouch for the body is no good for any body.
    const noHash = await vonageToken({ application_id: APP_ID });
    expect(await verifyVonageWebhook(config(), `Bearer ${noHash}`, body)).toBe('invalid');
  });
});

describe('who the AI receptionist rings for a caller who wants a person', () => {
  it('is Abdullah unless PHONE_TEAM_NUMBER says otherwise', () => {
    expect(parseTeamContact(undefined)).toEqual({ name: 'Abdullah', number: '447423262955' });
    expect(parseTeamContact('  ')).toBe(DEFAULT_TEAM_CONTACT);
    expect(parseTeamContact('07700 900123')).toEqual({ name: 'Abdullah', number: '447700900123' });
    expect(parseTeamContact('+44 7700 900123')).toEqual({ name: 'Abdullah', number: '447700900123' });
  });

  it('is nobody when switched off, or for a number we may not ring', () => {
    for (const raw of ['off', 'OFF', 'none', 'false', '0', 'no', 'disabled', '09065 123456', '07000 123456', 'not a number', '+1 202 555 0123']) {
      expect(parseTeamContact(raw)).toBeNull();
    }
  });
});
