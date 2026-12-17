const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8').replace(/\r\n/g, '\n');

function loadTs(relative, dependencies = {}, globals = {}) {
  const filename = path.join(root, relative);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, { Date, Number, String, Set, Math, JSON, Array, ...globals }, { filename })(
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

const presentation = loadTs('src/lib/phone-line-presentation.ts');
const caller = loadTs('src/lib/phone-line-caller.ts');
const NOW = new Date('2026-12-17T18:52:00.000Z');
const ringing = (extra = {}) => ({
  state: 'ringing', direction: 'incoming', number: '447911123456', caller: '07911 123456', lineCallId: 'c1', reason: null, ...extra,
});
const lineCall = (id, minutesAgo, extra = {}) => ({
  id, direction: 'inbound', status: 'answered', from: '447700900123', to: '441312877618', answeredBy: null,
  startedAt: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(), durationSeconds: 30, hasVoicemail: false, transcript: null, ...extra,
});

test('the caller number goes in the way the booking form takes it', () => {
  assert.equal(caller.lineCallerPhone('447911123456'), '07911123456');
  assert.equal(caller.lineCallerPhone('+44 7911 123456'), '07911123456');
  assert.equal(caller.lineCallerPhone('07911123456'), '07911123456');
  assert.equal(caller.lineCallerPhone('12025550123'), '+12025550123');
  assert.equal(caller.lineCallerPhone('0044791112345'), null);
  assert.equal(caller.lineCallerPhone('123'), null);
  assert.equal(caller.lineCallerPhone(''), null);
  assert.equal(caller.lineCallerPhone(null), null);
});

test('a customer ringing the line is a caller; a test ring, a callback, a hidden number and a finished call are not', () => {
  assert.deepEqual(plain(caller.callerFromCallEvent(ringing(), NOW)), {
    id: 'line:c1', callId: 'line:c1', phone: '07911123456', createdAt: NOW.toISOString(), receivedAt: NOW.toISOString(),
  });
  assert.equal(caller.callerFromCallEvent(ringing({ state: 'connected' }), NOW).phone, '07911123456');
  assert.equal(caller.callerFromCallEvent(ringing({ direction: 'test', lineCallId: null, number: null }), NOW), null);
  assert.equal(caller.callerFromCallEvent(ringing({ direction: 'outgoing', lineCallId: null }), NOW), null);
  assert.equal(caller.callerFromCallEvent(ringing({ number: null }), NOW), null);
  assert.equal(caller.callerFromCallEvent(ringing({ state: 'ended' }), NOW), null);
  assert.equal(caller.callerFromCallEvent(ringing({ lineCallId: null }), NOW), null);
  assert.equal(caller.callerFromCallEvent(null, NOW), null);
});

test('opening the app after a call fills the newest customer call from the last three minutes only', () => {
  const calls = [
    lineCall('old', 5),
    lineCall('two-min', 2),
    lineCall('one-min', 1, { from: '447911555012' }),
    lineCall('callback', 0.5, { direction: 'outbound', from: '441312877618' }),
    lineCall('withheld', 0.2, { from: null }),
  ];
  assert.deepEqual(plain(caller.callerFromRecentCalls(calls, NOW)), {
    id: 'line:one-min', callId: 'line:one-min', phone: '07911555012',
    createdAt: calls[2].startedAt, receivedAt: calls[2].startedAt,
  });
  assert.equal(caller.callerFromRecentCalls([lineCall('old', 5), lineCall('older', 30)], NOW), null);
  assert.equal(caller.callerFromRecentCalls([], NOW), null);
});

function hookRuntime({ current = null, recent = [], appState = 'active', token = true } = {}) {
  const state = { hooks: [], cursor: 0, effects: [], listeners: {}, appListeners: [], current, recent, appState, requests: [], calls: [] };
  const changed = (a, b) => !a || !b || b.some((value, index) => value !== a[index]);
  const react = {
    useState(initial) {
      const index = state.cursor++;
      if (!state.hooks[index]) state.hooks[index] = { value: initial };
      return [state.hooks[index].value, (value) => { state.hooks[index].value = value; }];
    },
    useRef(initial) { const index = state.cursor++; if (!state.hooks[index]) state.hooks[index] = { current: initial }; return state.hooks[index]; },
    useEffect(effect, deps) {
      const index = state.cursor++;
      if (!state.hooks[index] || changed(state.hooks[index].deps, deps)) {
        const previous = state.hooks[index];
        state.effects.push(() => { previous?.cleanup?.(); state.hooks[index] = { deps, cleanup: effect() }; });
      }
    },
  };
  const native = {
    currentCall: async () => state.current,
    addListener(event, listener) {
      state.listeners[event] = listener;
      return { remove() { delete state.listeners[event]; } };
    },
  };
  const hook = loadTs('src/hooks/usePhoneLineCaller.ts', {
    react,
    'react-native': { AppState: {
      get currentState() { return state.appState; },
      addEventListener(_, listener) {
        state.appListeners.push(listener);
        return { remove() { state.appListeners = state.appListeners.filter((item) => item !== listener); } };
      },
    } },
    '../../modules/tr-phone': { TrPhone: native },
    '@/lib/api': { api: {
      get hasAdminToken() { return token; },
      get: async (url) => { state.requests.push(url); return { calls: state.recent, ringing: [] }; },
    } },
    '@/lib/phone-line-caller': caller,
    '@/lib/phone-line-presentation': presentation,
    './useLatestRef': { useLatestRef: (value) => { const ref = react.useRef(value); ref.current = value; return ref; } },
  });
  const render = (enabled) => {
    state.cursor = 0;
    state.effects = [];
    const live = hook.usePhoneLineCaller({ enabled, onCall: (call) => state.calls.push(plain(call)) });
    state.effects.forEach((effect) => effect());
    return live;
  };
  return { state, render };
}

test('each customer fills the booking once, whether the ring, the call screen or the recent calls bring them', async () => {
  const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const rt = hookRuntime({ recent: [lineCall('earlier', 0, { startedAt: minutesAgo(1) })] });
  rt.render(true);
  await flush();
  // Opening the app: no call on the iPhone, so the call a minute ago fills the booking.
  assert.deepEqual(rt.state.calls.map((call) => call.callId), ['line:earlier']);
  assert.deepEqual(rt.state.requests, ['/api/mobile/admin/phone/line/calls']);

  // The iPhone rings with the app open: the number goes in at once, and the button shows it.
  rt.state.listeners.onCallState(ringing({ lineCallId: 'now' }));
  assert.equal(rt.render(true).state, 'ringing');
  rt.state.listeners.onCallState(ringing({ lineCallId: 'now', state: 'connected' }));
  assert.equal(rt.render(true).state, 'connected');

  // Back from the call screen during the call: the same caller is not offered twice.
  rt.state.current = ringing({ lineCallId: 'now', state: 'connected' });
  rt.state.appListeners.forEach((listener) => listener('active'));
  await flush();
  assert.equal(rt.state.requests.length, 1, 'a live call needs no list from the website');

  rt.state.listeners.onCallState(ringing({ lineCallId: 'now', state: 'ended' }));
  assert.equal(rt.render(true), null);
  rt.state.current = null;
  rt.state.recent = [lineCall('now', 0, { startedAt: minutesAgo(0.5) }), lineCall('earlier', 0, { startedAt: minutesAgo(1.5) })];
  rt.state.appListeners.forEach((listener) => listener('active'));
  await flush();
  assert.deepEqual(rt.state.calls.map((call) => call.callId), ['line:earlier', 'line:now']);
  assert.equal(rt.state.calls[1].phone, '07911123456');
});

test('signed out or in another workspace, nothing is asked, filled or shown', async () => {
  const rt = hookRuntime({ current: ringing() });
  assert.equal(rt.render(false), null);
  await flush();
  assert.deepEqual(rt.state.calls, []);
  assert.deepEqual(rt.state.requests, []);
  assert.equal(rt.state.listeners.onCallState, undefined);

  const on = hookRuntime({ current: ringing() });
  on.render(true);
  await flush();
  assert.equal(on.state.calls.length, 1);
  // Switching off removes the listeners and hides the call.
  assert.equal(on.render(false), null);
  assert.equal(on.state.listeners.onCallState, undefined);
  assert.equal(on.state.appListeners.length, 0);
});

test('the home screen: the wheel where "New Customer" was, Quick entry and Workspace in More, callers from the line', () => {
  const screen = read('src/components/AssistedChatScreen.tsx');
  const header = screen.slice(screen.indexOf('function PremiumAppHeader('), screen.indexOf('function HeaderNotificationButton('));
  assert.ok(header.includes('<PhoneLineHero'), 'the wheel is in the header');
  assert.ok(!screen.includes('HeaderPhoneLineButton'), 'the small phone button is gone');
  assert.ok(!header.includes('heroTitle') && !header.includes('heroHelper'), 'the big "New Customer" title is gone');
  assert.ok(!screen.includes('Add customer phone to call or WhatsApp'), 'the "Add customer phone" line is gone');
  // Under the wheel: the red figure first, then Bookings.
  const stats = header.slice(header.indexOf('<View style={styles.headerStatsRow}>'));
  assert.ok(stats.indexOf('<HeaderTodayTakings pence={todayTakingsPence} size="hero" />') > 0);
  assert.ok(stats.indexOf('<HeaderBookingsButton') > stats.indexOf('<HeaderTodayTakings'));
  assert.ok(header.indexOf('<PhoneLineHero') < header.indexOf('<View style={styles.headerStatsRow}>'));
  assert.match(screen, /onOpenMissed: \(\) => openPhoneLine\('missed'\),/);
  assert.match(screen, /onSendLink: sendLinkToCaller,/);
  assert.match(screen, /<PhoneLineModal visible=\{phoneLineOpen\} initialFilter=\{phoneLineFilter\}/);
  // Send link opens the location step's own send sheet, the caller's number already in.
  assert.match(screen, /setEditingStage\('LOCATION'\);\n\s*setLocationSendOpen\(true\);/);
  assert.match(screen, /sendOptionsOpen=\{locationSendOpen\}\n\s*onSendOptionsOpenChange=\{setLocationSendOpen\}/);
  const location = read('src/components/LocationSection.tsx');
  assert.match(location, /const sendOptionsOpen = onSendOptionsOpenChange \? Boolean\(sendOptionsOpenProp\) : sendOptionsOpenLocal;/);

  const home = screen.slice(screen.indexOf('<ScrollView\n'), screen.indexOf('</ScrollView>'));
  assert.ok(home.includes('<PremiumAppHeader'), 'the home scroll view was found');
  assert.ok(!home.includes('<QuickEntryComposer') && !home.includes('<CustomerAudienceCard'), 'both cards left the home screen');
  assert.match(screen, /<MoreCardModal visible=\{quickEntryOpen\}[\s\S]*?<QuickEntryComposer[\s\S]*?<\/MoreCardModal>/);
  assert.match(screen, /<MoreCardModal visible=\{workspaceOpen\}[\s\S]*?<CustomerAudienceCard[\s\S]*?onManageCustomers=\{openCustomersFromWorkspace\}[\s\S]*?<\/MoreCardModal>/);
  assert.match(screen, /id: 'quick-entry',[\s\S]*?onPress: \(\) => setQuickEntryOpen\(true\)/);
  assert.match(screen, /id: 'workspace',[\s\S]*?onPress: \(\) => setWorkspaceOpen\(true\)/);
  assert.match(screen, /usePhoneLineCaller\(\{ enabled: hydrated && phoneLineEnabled, onCall: handleIncomingCall \}\)/);
  assert.match(screen, /usePhoneLineSummary\(\{ enabled: hydrated && phoneLineEnabled, live: phoneLineLive \}\)/);
  assert.match(screen, /\|\| phoneLineOpen \|\| quickEntryOpen \|\| workspaceOpen \|\| workspaceDismissing/);

  const more = read('src/components/MoreSheet.tsx');
  assert.match(more, /ids: \[\s*'quick-entry',\s*'copy-location-link'/);
  assert.match(more, /ids: \['workspace', 'recent-customers'/);
});

const wheel = loadTs('src/lib/phone-wheel.ts', { './phone-line-presentation': presentation });

test('the wheel says what the line is doing, like the markings on a tyre', () => {
  const now = NOW.getTime();
  const ready = { ready: true, callsToday: 3, missedToday: 1, voicemailToday: 0 };
  assert.deepEqual(plain(wheel.phoneHeroView(null, ready, '0131 287 7618', now)), {
    wheel: 'idle', top: 'TYRE RESCUE LINE   0131 287 7618', bottom: 'READY   3 CALLS TODAY', number: null, department: null, detail: '',
  });
  assert.equal(wheel.phoneHeroView(null, { ...ready, callsToday: 1 }, '0131 287 7618', now).bottom, 'READY   1 CALL TODAY');
  assert.equal(wheel.phoneHeroView(null, null, '0131 287 7618', now).bottom, 'CHECKING THE LINE');
  const off = wheel.phoneHeroView(null, { ...ready, ready: false }, '0131 287 7618', now);
  assert.equal(off.wheel, 'offline');
  assert.equal(off.bottom, 'NOT RINGING THIS IPHONE YET');

  // Ringing: what the caller pressed goes on the tyre and the number under it.
  const emergency = wheel.phoneHeroView(ringing({ department: 'emergency' }), ready, '0131 287 7618', now);
  assert.deepEqual(plain(emergency), {
    wheel: 'ringing', top: 'INCOMING   PRESSED 1', bottom: 'EMERGENCY MOBILE FITTING', number: '07911 123456', department: 'emergency', detail: 'Ringing on our line',
  });
  // Before the website sends the menu choice: a plain incoming call.
  const plainCall = wheel.phoneHeroView(ringing(), ready, '0131 287 7618', now);
  assert.equal(plainCall.top, 'INCOMING CALL');
  assert.equal(plainCall.bottom, 'OUR LINE 0131 287 7618');
  assert.equal(wheel.phoneHeroView(ringing({ department: 'nonsense' }), ready, '0131 287 7618', now).department, null);
  assert.equal(wheel.phoneHeroView(ringing({ direction: 'test', number: null, caller: 'Tyre Rescue test call' }), ready, '0131 287 7618', now).top, 'TEST CALL');

  const out = wheel.phoneHeroView(ringing({ state: 'connecting', direction: 'outgoing', number: '07700900123' }), ready, '0131 287 7618', now);
  assert.equal(out.wheel, 'connecting');
  assert.equal(out.top, 'CALLING');
  assert.equal(out.detail, 'Calling from our line 0131 287 7618');

  const on = wheel.phoneHeroView(ringing({ state: 'connected', department: 'garage', connectedAt: now - 134_000 }), ready, '0131 287 7618', now);
  assert.equal(on.wheel, 'connected');
  assert.equal(on.top, 'ON CALL   2:14');
  assert.equal(on.bottom, 'GARAGE APPOINTMENT');
  assert.equal(on.detail, 'Pressed 2: garage appointment');
  assert.equal(wheel.phoneHeroView(ringing({ state: 'ended' }), ready, '0131 287 7618', now).wheel, 'idle');

  assert.equal(wheel.callClock(now - 7_000, now), '0:07');
  assert.equal(wheel.callClock(now - (3600 + 2 * 60 + 9) * 1000, now), '1:02:09');
  assert.equal(wheel.callClock(null, now), '0:00');
});

test('today on our line: calls, missed and voicemail, by London day', () => {
  const calls = [
    lineCall('a', 5, { answeredBy: 'Ahmad' }),
    lineCall('b', 30, { status: 'missed' }),
    lineCall('c', 60, { status: 'voicemail', hasVoicemail: true }),
    lineCall('d', 90, { direction: 'outbound', from: '441312877618', to: '447700900123' }),
    lineCall('e', 2, { status: 'ringing' }),
    lineCall('f', 26 * 60, { status: 'missed' }),
  ].map((call) => ({ ...call, department: null }));
  assert.deepEqual(plain(wheel.summarizeLineCalls(calls, NOW)), { callsToday: 5, missedToday: 2, voicemailToday: 1 });
  assert.deepEqual(calls.map((call) => presentation.callRowOutcome(call).text), ['Answered by Ahmad', 'Missed', 'Voicemail', 'Called out', 'Ringing', 'Missed']);
  assert.equal(presentation.callLength(190), '3:10');
  assert.equal(presentation.callLength(0), '');
  // The menu choice, once the website sends it; anything else is no choice.
  const listed = presentation.normalizeLineCalls({ calls: [
    { id: 'x', direction: 'inbound', status: 'missed', startedAt: NOW.toISOString(), department: 'garage' },
    { id: 'y', direction: 'inbound', status: 'missed', startedAt: NOW.toISOString(), department: 'sales' },
  ] });
  assert.deepEqual(plain(listed.calls.map((call) => call.department)), ['garage', null]);
});

test('the wheel is drawn whole: 72 grooves, 5 split spokes, a caliper and arcs for the markings', () => {
  assert.equal(wheel.treadGrooves().length, 72);
  assert.equal(wheel.discHoles().length, 30);
  assert.equal(wheel.spokePolygons().length, 10);
  assert.notDeepEqual(plain(wheel.spokePolygons(7)), plain(wheel.spokePolygons()));
  assert.match(wheel.caliperPath(), /^M [\d.]+,[\d.]+ A 64 64 0 0 1 [\d.]+,[\d.]+ L [\d.]+,[\d.]+ A 43 43 0 0 0 [\d.]+,[\d.]+ Z$/);
  // Over the top clockwise; along the bottom anticlockwise, so both read upright.
  assert.match(wheel.SIDEWALL_TOP_ARC, /^M 35\.00,120\.00 A 85 85 0 0 1 205\.00,120\.00$/);
  assert.match(wheel.SIDEWALL_BOTTOM_ARC, /^M 24\.00,120\.00 A 96 96 0 0 0 216\.00,120\.00$/);
  const component = read('src/components/PhoneWheel.tsx');
  assert.match(component, /from 'react-native-svg'/);
  assert.match(component, /spinning = \(state === 'ringing' \|\| state === 'connecting'\) && !reducedMotion/);
});

test('the call buttons under the wheel reach the iPhone: answer, mute, speaker, keypad', () => {
  const hero = read('src/components/PhoneLineHero.tsx');
  assert.match(hero, /phone\.answerCall\(\)/);
  assert.match(hero, /phone\.setMuted\(!live\.muted\)/);
  assert.match(hero, /phone\.setSpeaker\(!live\.speaker\)/);
  assert.match(hero, /phone\.sendDigits\(digit\)/);
  assert.match(hero, /phone\.endCall\(\)/);
  const module = read('modules/tr-phone/index.ts');
  for (const name of ['answerCall(): Promise<boolean>', 'setMuted(muted: boolean): Promise<boolean>', 'setSpeaker(on: boolean): Promise<boolean>', 'sendDigits(digits: string): Promise<boolean>']) {
    assert.ok(module.includes(name), name);
  }
  const swift = read('modules/tr-phone/ios/TrPhoneModule.swift');
  for (const name of ['answerCall', 'setMuted', 'setSpeaker', 'sendDigits']) assert.ok(swift.includes(`AsyncFunction("${name}")`), name);
  const manager = read('modules/tr-phone/ios/TrPhoneCallManager.swift');
  assert.match(manager, /CXAnswerCallAction\(call: entry\.uuid\)/);
  assert.match(manager, /CXPlayDTMFCallAction\(call: entry\.uuid, digits: clean, type: \.singleTone\)/);
  assert.match(manager, /client\.sendDTMF\(id, withDigits: action\.digits\)/);
  assert.match(manager, /overrideOutputAudioPort\(on \? \.speaker : \.none\)/);
  assert.match(manager, /update\.supportsDTMF = true/);
  assert.doesNotMatch(manager, /supportsDTMF = false/);
  // The menu choice rides on the ring, once the website sends it.
  assert.match(manager, /\["emergency", "garage", "enquiry"\]\.contains\(\$0\)/);
  assert.match(manager, /"connectedAt": entry\.connectedAt\.map/);
  // Review fixes: dialling out never shows Answer; speaker waits for the call's audio; a refused mute goes back.
  assert.match(manager, /\(entry\.answered \|\| entry\.direction == \.outgoing\) \? "connecting" : "ringing"/);
  assert.match(manager, /guard audioActive, let entry = call else \{ return \}/);
  assert.match(manager, /audioActive = true\n\s*if let entry = call, entry\.speaker \{/);
  assert.match(manager, /audioActive = false\n\s*VGVoiceClient\.disableAudio/);
  assert.match(manager, /entry\.muted = !muted/);
});
