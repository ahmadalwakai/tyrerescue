#!/usr/bin/env node
/**
 * One-off Vonage set-up for the in-house phone system. Each step changes the
 * Vonage account, so run one step at a time, and only once the owner has said yes.
 *
 *   node scripts/vonage-phone-setup.mjs status       read only: balance, numbers, application
 *   node scripts/vonage-phone-setup.mjs create-app   Voice application (eu-west, signed webhooks);
 *                                                    the private key goes straight into .env.local
 *   node scripts/vonage-phone-setup.mjs create-user  the "office" user the admin panel signs in as
 *   node scripts/vonage-phone-setup.mjs link-number  points VONAGE_NUMBER at the application:
 *                                                    from then on, calls to it reach the website
 *
 * Reads VONAGE_API_KEY, VONAGE_API_SECRET, VONAGE_NUMBER and, after create-app,
 * VONAGE_APPLICATION_ID and VONAGE_PRIVATE_KEY from .env.local. Never prints a secret.
 */
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ENV_FILE = resolve(process.cwd(), '.env.local');
const SITE = process.env.PHONE_WEBHOOK_BASE_URL || 'https://www.tyrerescue.uk';
const REGIONAL_API = 'https://api-eu.vonage.com';
const PANEL_USER = 'office';

function readEnv() {
  const env = {};
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (/^".*"$/.test(value)) value = value.slice(1, -1);
    env[match[1]] = value;
  }
  return env;
}

function need(env, name) {
  if (!env[name]) throw new Error(`${name} is missing from .env.local`);
  return env[name];
}

function basicAuth(env) {
  return `Basic ${Buffer.from(`${need(env, 'VONAGE_API_KEY')}:${need(env, 'VONAGE_API_SECRET')}`).toString('base64')}`;
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

/** RS256 application JWT, as lib/phone/auth.ts makes it. */
function appJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    application_id: need(env, 'VONAGE_APPLICATION_ID'), iat: now, exp: now + 300, jti: randomUUID(),
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const key = need(env, 'VONAGE_PRIVATE_KEY').replace(/\\n/g, '\n');
  return `${header}.${payload}.${signer.sign(key).toString('base64url')}`;
}

async function call(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: response.status, body };
}

function webhook(hook) {
  return { address: `${SITE}/api/webhooks/vonage/voice/${hook}`, http_method: 'POST' };
}

async function status(env) {
  const auth = { Authorization: basicAuth(env) };
  const balance = await call('https://rest.nexmo.com/account/get-balance', { headers: auth });
  console.log('balance:', balance.status, balance.body?.value);
  const numbers = await call('https://rest.nexmo.com/account/numbers', { headers: auth });
  for (const number of numbers.body?.numbers ?? []) {
    console.log('number:', number.msisdn, number.type, 'features', number.features, 'app_id', number.app_id ?? 'none');
  }
  if (env.VONAGE_APPLICATION_ID) {
    const app = await call(`https://api.nexmo.com/v2/applications/${env.VONAGE_APPLICATION_ID}`, { headers: auth });
    const voice = app.body?.capabilities?.voice;
    console.log('application:', app.status, app.body?.name, 'region', voice?.region,
      'signed', voice?.signed_callbacks, 'answer', voice?.webhooks?.answer_url?.address);
  } else {
    console.log('application: none yet');
  }
}

async function createApp(env) {
  if (env.VONAGE_APPLICATION_ID) throw new Error('VONAGE_APPLICATION_ID is already in .env.local; not creating another.');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const result = await call('https://api.nexmo.com/v2/applications', {
    method: 'POST',
    headers: { Authorization: basicAuth(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Tyre Rescue phone',
      keys: { public_key: publicKey },
      capabilities: {
        voice: {
          webhooks: { answer_url: webhook('answer'), event_url: webhook('event') },
          signed_callbacks: true,
          region: 'eu-west',
          conversations_ttl: 24,
        },
      },
      privacy: { improve_ai: false },
    }),
  });
  if (result.status !== 201 && result.status !== 200) {
    throw new Error(`Vonage refused the application: HTTP ${result.status} ${result.body?.title ?? ''}`);
  }
  appendFileSync(ENV_FILE, [
    '',
    '# Vonage Voice application for the phone system (created by scripts/vonage-phone-setup.mjs)',
    `VONAGE_APPLICATION_ID=${result.body.id}`,
    `VONAGE_PRIVATE_KEY="${privateKey.trim().replace(/\n/g, '\\n')}"`,
    '',
  ].join('\n'));
  console.log('application created:', result.body.id, '(id and private key saved to .env.local)');
}

async function createUser(env) {
  const result = await call(`${REGIONAL_API}/v1/users`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${appJwt(env)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: PANEL_USER, display_name: 'Tyre Rescue office' }),
  });
  if (result.status === 409) return console.log(`user "${PANEL_USER}" already exists`);
  if (result.status !== 201 && result.status !== 200) throw new Error(`Vonage refused the user: HTTP ${result.status}`);
  console.log(`user "${PANEL_USER}" created:`, result.body?.id);
}

async function linkNumber(env) {
  const form = new URLSearchParams({
    country: 'GB',
    msisdn: need(env, 'VONAGE_NUMBER').replace(/^\+/, ''),
    app_id: need(env, 'VONAGE_APPLICATION_ID'),
  });
  const result = await call('https://rest.nexmo.com/number/update', {
    method: 'POST',
    headers: { Authorization: basicAuth(env), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (result.status !== 200) throw new Error(`Vonage refused the link: HTTP ${result.status} ${result.body?.['error-code-label'] ?? ''}`);
  console.log('number linked to the application: calls now reach the website');
}

const steps = { status, 'create-app': createApp, 'create-user': createUser, 'link-number': linkNumber };
const step = steps[process.argv[2]];
if (!step) {
  console.error(`Usage: node scripts/vonage-phone-setup.mjs <${Object.keys(steps).join('|')}>`);
  process.exit(2);
}
step(readEnv()).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
