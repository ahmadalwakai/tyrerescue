const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

function loadTs(relative, dependencies = {}, globals = {}) {
  const filename = path.join(root, relative);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, { Date, Number, String, Set, Math, JSON, ...globals }, { filename })(
    (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    }, loaded, loaded.exports,
  );
  return loaded.exports;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
/** Values made inside the test sandbox, as plain values of this realm. */
const plain = (value) => JSON.parse(JSON.stringify(value));

function phoneLine({ central = true, voipToken = 'ab'.repeat(32), ok = true, microphone = true, respond } = {}) {
  const requests = [];
  const listeners = {};
  const native = {
    credentials: null,
    voipToken,
    pushEnvironment: () => 'production',
    getVoipToken: async () => native.voipToken,
    microphoneAsks: 0,
    microphone,
    requestMicrophone: async () => { native.microphoneAsks += 1; return native.microphone; },
    setCredentials(apiBase, token) { native.credentials = { apiBase, token }; return true; },
    clearCredentials() { native.credentials = null; },
    addListener(event, listener) { listeners[event] = listener; return { remove() {} }; },
  };
  const helpers = loadTs('src/lib/phone-line.ts', {
    'react-native': { AppState: { addEventListener: (event, listener) => { listeners.appState = listener; return { remove() {} }; } } },
    '../../modules/tr-phone': { TrPhone: native },
    './admin-device-metadata': { readAdminDeviceMetadata: () => ({ deviceName: 'Ahmad iPhone', appVersion: '1.0.34' }) },
    './api': { isCentralAdminApiBaseUrl: () => central },
  }, {
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      requests.push({ url, method: init.method, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      if (respond) await respond(init.method);
      return { ok };
    },
  });
  return { helpers, native, requests, listeners };
}

test('signing in hands the session to the iPhone and registers its VoIP token once', async () => {
  const { helpers, native, requests } = phoneLine();
  helpers.syncPhoneLineSession({ token: 'acs_v1.abc.def', apiBaseUrl: 'https://www.tyrerescue.uk/' });
  helpers.syncPhoneLineSession({ token: 'acs_v1.abc.def', apiBaseUrl: 'https://www.tyrerescue.uk' });
  await flush();
  assert.deepEqual(native.credentials, { apiBase: 'https://www.tyrerescue.uk', token: 'acs_v1.abc.def' });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    url: 'https://www.tyrerescue.uk/api/mobile/admin/phone/line/device',
    method: 'POST',
    auth: 'Bearer acs_v1.abc.def',
    body: { voipToken: 'ab'.repeat(32), environment: 'production', deviceName: 'Ahmad iPhone', appVersion: '1.0.34' },
  });
});

test('a VoIP token that arrives later is registered then', async () => {
  const { helpers, native, requests, listeners } = phoneLine({ voipToken: null });
  helpers.syncPhoneLineSession({ token: 't1', apiBaseUrl: 'https://www.tyrerescue.uk' });
  await flush();
  assert.equal(requests.length, 0);
  native.voipToken = 'cd'.repeat(32);
  listeners.onVoipToken({ token: native.voipToken });
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.voipToken, 'cd'.repeat(32));
});

test('a failed registration is tried again when the app comes back', async () => {
  const line = phoneLine({ ok: false });
  line.helpers.syncPhoneLineSession({ token: 't1', apiBaseUrl: 'https://www.tyrerescue.uk' });
  await flush();
  line.listeners.appState('active');
  await flush();
  assert.equal(line.requests.length, 2);
});

test('another backend, or signing out, takes the session off the iPhone', async () => {
  const other = phoneLine({ central: false });
  other.helpers.syncPhoneLineSession({ token: 't1', apiBaseUrl: 'https://example.com' });
  await flush();
  assert.equal(other.native.credentials, null);
  assert.equal(other.requests.length, 0);

  const { helpers, native, requests } = phoneLine();
  helpers.syncPhoneLineSession({ token: 't1', apiBaseUrl: 'https://www.tyrerescue.uk' });
  await flush();
  await helpers.forgetPhoneLineDevice();
  assert.equal(native.credentials, null);
  assert.deepEqual(requests.map((request) => request.method), ['POST', 'DELETE']);
  assert.deepEqual(requests[1].body, { voipToken: 'ab'.repeat(32) });
});

test('an iPhone without the microphone is taken off the line, and put back once it is allowed', async () => {
  const { helpers, native, requests, listeners } = phoneLine({ microphone: false });
  helpers.syncPhoneLineSession({ token: 't1', apiBaseUrl: 'https://www.tyrerescue.uk' });
  await flush();
  listeners.appState('active');
  await flush();
  // Asked each time, but removed only once.
  assert.equal(native.microphoneAsks, 2);
  assert.deepEqual(requests.map((request) => request.method), ['DELETE']);
  native.microphone = true;
  listeners.appState('active');
  await flush();
  assert.deepEqual(requests.map((request) => request.method), ['DELETE', 'POST']);
});

test('signing out waits for a registration on its way, so the removal lands last', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { helpers, requests } = phoneLine({ respond: (method) => (method === 'POST' ? gate : undefined) });
  helpers.syncPhoneLineSession({ token: 't1', apiBaseUrl: 'https://www.tyrerescue.uk' });
  await flush();
  const signingOut = helpers.forgetPhoneLineDevice();
  await flush();
  assert.deepEqual(requests.map((request) => request.method), ['POST']);
  release();
  await signingOut;
  assert.deepEqual(requests.map((request) => request.method), ['POST', 'DELETE']);
});

test('both sign-out paths stop this iPhone ringing, and sign-in starts it', () => {
  assert.match(read('src/components/AssistedChatScreen.tsx'), /clearTopicSubscriptionFlag\(isCurrent\), forgetPhoneLineDevice\(\)/);
  assert.match(read('src/components/security/AdminAppLockProvider.tsx'), /phoneLine\.forgetPhoneLineDevice\(\)/);
  assert.match(read('src/hooks/useAdminSession.ts'), /syncPhoneLineSession\(session \? \{ token: session\.token, apiBaseUrl \} : null\)/);
});

test('the screen shows numbers the way people read them, and says what happened', () => {
  const view = loadTs('src/lib/phone-line-presentation.ts');
  assert.equal(view.formatLineNumber('447911123456'), '07911 123456');
  assert.equal(view.formatLineNumber('+441312877618'), '0131 287 7618');
  assert.equal(view.formatLineNumber('02079460000'), '020 7946 0000');
  assert.equal(view.formatLineNumber('123'), '123');

  const { calls, ringing } = view.normalizeLineCalls({
    calls: [
      { id: 'a', direction: 'inbound', status: 'completed', from: '447911123456', answeredBy: 'Ahmad', startedAt: '2026-12-17T10:00:00Z', durationSeconds: 130 },
      { id: 'b', direction: 'inbound', status: 'voicemail', from: '447911123456', startedAt: '2026-12-17T10:05:00Z', hasVoicemail: true, transcript: 'Flat tyre' },
      { id: 'c', direction: 'outbound', status: 'completed', to: '447911123456', startedAt: '2026-12-17T10:09:00Z', durationSeconds: 0 },
      { id: 'bad', status: 'nonsense', startedAt: '2026-12-17T10:00:00Z' },
    ],
    ringing: [{ id: 'r' }],
  });
  assert.equal(ringing, 1);
  assert.deepEqual(plain(calls.map((call) => call.id)), ['a', 'b', 'c']);
  assert.deepEqual(plain(view.callOutcome(calls[0])), { text: 'Answered by Ahmad, 2:10', tone: 'success' });
  assert.deepEqual(plain(view.callOutcome(calls[1])), { text: 'Missed, left a voicemail', tone: 'danger' });
  assert.deepEqual(plain(view.callOutcome(calls[2])), { text: 'Called, no answer', tone: 'muted' });
  assert.equal(view.normalizeLineStatus({ number: '0131 287 7618', ringSeconds: 25, iphoneRingingReady: true, myRingingDevices: 1 }).myRingingDevices, 1);
  assert.equal(view.normalizeLineStatus({}), null);
});

test('a voicemail plays in the call list, from the website and with the admin token', () => {
  const view = loadTs('src/lib/phone-line-presentation.ts', {}, { encodeURIComponent });
  assert.equal(view.lineVoicemailPath('3f2c1a9e-0b7d-4c55-9e21-6a1b2c3d4e5f'), '/api/mobile/admin/phone/line/calls/3f2c1a9e-0b7d-4c55-9e21-6a1b2c3d4e5f/voicemail');
  assert.equal(view.lineVoicemailPath('a/b?c'), '/api/mobile/admin/phone/line/calls/a%2Fb%3Fc/voicemail');
  const row = read('src/components/PhoneLineModal.tsx');
  const callRow = row.slice(row.indexOf('export function PhoneLineCallRow'), row.indexOf('const s = StyleSheet.create'));
  // Only calls with a voicemail get a player, and it asks our own API (the player adds the token for that origin only).
  assert.match(callRow, /\{call\.hasVoicemail \? \(/);
  assert.match(callRow, /<VoiceMessageBubble uri=\{`\$\{getApiBaseUrl\(\)\}\$\{lineVoicemailPath\(call\.id\)\}`\} mine=\{false\} scopeKey=\{call\.id\} active=\{!disabled\} \/>/);
  // During a call (ringing, connecting or on it) the player is off and cannot be pressed: it would take the call's audio.
  assert.match(callRow, /pointerEvents=\{disabled \? 'none' : 'auto'\}/);
  assert.match(row, /<PhoneLineCallRow key=\{call\.id\} call=\{call\} disabled=\{Boolean\(onCall\)\}/);
  assert.match(row, /const \[onCall, setOnCall\] = useState<PhoneCallEvent \| null>\(null\)/);
  assert.match(read('src/components/VoiceMessageBubble.tsx'), /useEffect\(\(\) => \{\r?\n    if \(!active\) return;/);
  assert.match(read('src/components/VoiceMessageBubble.tsx'), /new URL\(sourceUri\)\.origin === new URL\(getApiBaseUrl\(\)\)\.origin\) headers = \{ Authorization: `Bearer \$\{token\}` \}/);
});

test('a call recording plays in the call list like a voicemail, never during a call', () => {
  const view = loadTs('src/lib/phone-line-presentation.ts', {}, { encodeURIComponent });
  assert.equal(view.lineRecordingPath('3f2c1a9e-0b7d-4c55-9e21-6a1b2c3d4e5f'), '/api/mobile/admin/phone/line/calls/3f2c1a9e-0b7d-4c55-9e21-6a1b2c3d4e5f/recording');
  assert.equal(view.lineRecordingPath('a/b?c'), '/api/mobile/admin/phone/line/calls/a%2Fb%3Fc/recording');
  const { calls } = view.normalizeLineCalls({
    calls: [
      { id: 'a', direction: 'inbound', status: 'completed', startedAt: '2026-12-18T01:00:00Z', hasRecording: true },
      { id: 'b', direction: 'outbound', status: 'completed', startedAt: '2026-12-18T01:00:00Z', hasRecording: 'yes' },
      { id: 'c', direction: 'inbound', status: 'completed', startedAt: '2026-12-18T01:00:00Z' },
    ],
  });
  assert.deepEqual(plain(calls.map((call) => call.hasRecording)), [true, false, false]);
  const row = read('src/components/PhoneLineModal.tsx');
  const callRow = row.slice(row.indexOf('export function PhoneLineCallRow'), row.indexOf('const s = StyleSheet.create'));
  const player = callRow.slice(callRow.indexOf('{call.hasRecording ? ('));
  assert.ok(callRow.includes('{call.hasRecording ? ('));
  assert.match(player, /<VoiceMessageBubble uri=\{`\$\{getApiBaseUrl\(\)\}\$\{lineRecordingPath\(call\.id\)\}`\} mine=\{false\} scopeKey=\{`recording:\$\{call\.id\}`\} active=\{!disabled\} label="call recording" \/>/);
  // VoiceOver says what it plays; the chat's voice messages keep their words.
  assert.match(read('src/components/VoiceMessageBubble.tsx'), /accessibilityLabel=\{playback\.playing \? `Pause \$\{label\}` : `Play \$\{label\}`\}/);
  assert.match(read('src/components/VoiceMessageBubble.tsx'), /label = 'voice message',/);
  assert.match(player, /pointerEvents=\{disabled \? 'none' : 'auto'\} testID="phone-line-recording"/);
});

test('the ringing screen says what the caller pressed, in the call list words', () => {
  const swift = read('modules/tr-phone/ios/TrPhoneCallManager.swift');
  const report = swift.slice(swift.indexOf('private func reportIncoming'), swift.indexOf('private func watchRinging'));
  assert.match(report, /update\.localizedCallerName = Self\.ringName\(caller: caller, department: department\)/);
  const wheel = read('src/lib/phone-wheel.ts');
  for (const department of ['emergency', 'garage', 'enquiry']) {
    const short = new RegExp(`${department}: \\{ key: '\\d', label: '[^']+', short: '([^']+)' \\}`).exec(wheel)[1];
    assert.ok(swift.includes(`case "${department}": return "${short} · \\(caller)"`), department);
  }
  assert.match(swift, /default: return caller/);
});

test('the iPhone build has the call pieces: plugin, background modes, module and library', () => {
  const app = JSON.parse(read('app.json'));
  assert.ok(app.expo.plugins.includes('./plugins/with-tr-phone'));
  let action;
  const plugin = (() => {
    const loaded = { exports: {} };
    vm.runInNewContext(`(function(require,module,exports){${read('plugins/with-tr-phone.js')}\n})`, {})(
      (name) => {
        assert.equal(name, 'expo/config-plugins');
        return { withInfoPlist: (config, mod) => { action = mod; return config; } };
      }, loaded, loaded.exports,
    );
    return loaded.exports;
  })();
  plugin({});
  const result = action({ modResults: { UIBackgroundModes: ['remote-notification', 'audio'] } });
  assert.deepEqual(result.modResults.UIBackgroundModes, ['remote-notification', 'audio', 'voip']);

  const moduleConfig = JSON.parse(read('modules/tr-phone/expo-module.config.json'));
  assert.deepEqual(moduleConfig.apple, { modules: ['TrPhoneModule'], appDelegateSubscribers: ['TrPhoneAppDelegateSubscriber'] });
  assert.match(read('modules/tr-phone/ios/TrPhone.podspec'), /s\.dependency 'VonageClientSDKVoice', '2\.9\.0'/);
  assert.match(app.expo.ios.infoPlist.NSMicrophoneUsageDescription, /phone calls/);
});

test('every call push reports a call to iOS before finishing, as Apple requires', () => {
  const swift = read('modules/tr-phone/ios/TrPhoneCallManager.swift');
  const handler = swift.slice(swift.indexOf('didReceiveIncomingPushWith'), swift.indexOf('// MARK: - CallKit'));
  assert.match(handler, /guard type == \.voIP else \{ completion\(\); return \}/);
  assert.match(handler, /reportIncoming\(/);
  const report = swift.slice(swift.indexOf('private func reportIncoming'), swift.indexOf('private func watchRinging'));
  assert.match(report, /provider\.reportNewIncomingCall\(with: entry\.uuid, update: update\)/);
  assert.match(report, /defer \{ completion\(\) \}/);
  assert.match(swift, /VGVoiceClient\.isUsingCallKit = true/);
  assert.match(swift, /VGClientConfig\(region: \.EU\)/);
  assert.match(swift, /VGVoiceClient\.enableAudio\(audioSession\)/);
  assert.match(swift, /connect\(\["join": lineCallId\]\)/);
});

test('answering holds voicemail off, signs in afresh, and stops with the website', () => {
  const swift = read('modules/tr-phone/ios/TrPhoneCallManager.swift');
  const answer = swift.slice(swift.indexOf('perform action: CXAnswerCallAction'), swift.indexOf('perform action: CXStartCallAction'));
  // Pressing Answer tells the website first; a 409 ends the call as taken elsewhere.
  assert.match(answer, /announceAnswer\(lineCallId\)[\s\S]*self\.join\(entry/);
  assert.match(answer, /reason: \.answeredElsewhere/);
  assert.match(swift, /\/line\/calls\/\\\(id\)\/answering/);
  assert.match(swift, /done\(status != 409\)/);
  // The iPhone stops ringing at the ring time; the website a moment later.
  assert.match(swift, /\.now\(\) \+ ringSeconds, execute: deadline/);
  assert.match(swift, /min\(40,/);
  // No Vonage sign-in is kept between calls or across admins.
  assert.doesNotMatch(swift, /sessionUntil/);
  assert.match(read('modules/tr-phone/ios/TrPhoneModule.swift'), /setCredentials[\s\S]*dropSession\(\)[\s\S]*clearCredentials[\s\S]*dropSession\(\)/);
  // A hang-up that arrives before the leg's id is kept for when it does.
  assert.match(swift, /endedVonageCalls\.insert\(callId\)/);
  assert.match(answer + swift, /!self\.endedEarly\(vonageCallId\)/);
});
