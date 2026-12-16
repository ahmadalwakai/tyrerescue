const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const filename = path.join(__dirname, '../src/components/AssistedChatScreen.tsx');
const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function nodes(predicate, root = source) {
  const result = [];
  function visit(node) {
    if (predicate(node)) result.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return result;
}

function declaration(name) {
  const matches = nodes((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === name);
  assert.equal(matches.length, 1, `Expected one production declaration of ${name}`);
  return matches[0].initializer;
}

function evaluate(expression, globals = {}) {
  const compiled = ts.transpileModule(`module.exports = (${expression.getText(source)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const element = (type, props, key) => ({ type, props, key });
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    ...globals,
    module,
    exports: module.exports,
    require(name) {
      assert.equal(name, 'react/jsx-runtime');
      return { jsx: element, jsxs: element };
    },
  }, { filename });
  return module.exports;
}

function callback(name, globals) {
  const initializer = declaration(name);
  assert.ok(ts.isCallExpression(initializer));
  return evaluate(initializer.arguments[0], globals);
}

function hookOptions(name, globals) {
  const calls = nodes((node) => ts.isCallExpression(node) && node.expression.getText(source) === name);
  assert.equal(calls.length, 1, `Expected one production ${name} call`);
  return evaluate(calls[0].arguments[0], globals);
}

function loadHelpers(relative, dependencies = {}) {
  const helperFilename = path.join(__dirname, '../src', relative);
  const compiled = ts.transpileModule(fs.readFileSync(helperFilename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  const require = (name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  };
  vm.runInNewContext(compiled, { module, exports: module.exports, require }, { filename: helperFilename });
  return module.exports;
}

const phoneHelpers = loadHelpers('lib/incoming-phone-call.ts');
const moneyHelpers = loadHelpers('lib/money.ts');
const waitingHelpers = loadHelpers('lib/waiting-callers.ts', { './incoming-phone-call': phoneHelpers });
const layers = nodes((node) => ts.isJsxElement(node) && node.openingElement.attributes.properties.some((attribute) => (
  ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'testID'
  && ts.isStringLiteral(attribute.initializer) && attribute.initializer.text === 'incoming-call-notification-layer'
)));
assert.equal(layers.length, 1, 'The screen must own one incoming-call notification layer');
const layer = layers[0];

const call = (id = 'one') => ({
  id: `event-${id}`, callId: id, phone: '+447700900123',
  createdAt: '2026-10-28T12:00:00Z', receivedAt: '2026-10-28T12:00:01Z',
});

/** The production rule for "this booking already has something in it". */
const hasDraftContentDeclaration = nodes((node) => ts.isFunctionDeclaration(node) && node.name?.getText(source) === 'hasDraftContent');
assert.equal(hasDraftContentDeclaration.length, 1);
const hasDraftContent = evaluate({ getText: () => `(${hasDraftContentDeclaration[0].getText(source)})` },
  { buildBookingTyreLinePayload: (lines = []) => lines.filter((line) => line.size) });
const blankDraft = (patch = {}) => ({
  location: { address: '', lat: null }, tyreLines: [], note: '', bookingType: 'asap', quote: null, dispatchedRefNumber: null,
  ...patch, customer: { phone: '', name: '', email: '', ...patch.customer },
});

/** Execute the real parent callbacks and JSX, without mounting unrelated app services. */
function screenHarness(overrides = {}) {
  const state = {
    hydrated: true, activeProjectId: 'tyrerescue', activeStage: 'CUSTOMER',
    operatorModalActive: false, urgentPopupOpen: false, driverJourneys: { visible: false },
    scope: 'tyrerescue:1:1', caller: null, popup: null, dismissedHistory: null,
    pending: null, phone: '', focused: false, history: { status: 'checking', matches: [] },
    draft: blankDraft(),
    updates: [], editingStages: [], synced: false, notices: [], clears: 0, now: Date.parse('2026-10-28T12:00:02Z'),
    apiRevision: 1, sessionRevision: 1, ...overrides,
  };
  const callerRef = { current: state.caller };
  const phoneRef = { current: state.phone };
  class TestDate extends Date { static now() { return state.now; } }
  function context() {
    const globals = {
      ...state,
      Date: TestDate,
      flashNotice: (notice) => { state.notices.push(notice); },
      draftRef: { get current() { return state.draft; } },
      clear: () => { state.clears += 1; state.draft = blankDraft(); },
      hasDraftContent,
      StatusBanner: 'StatusBanner', AppButton: 'AppButton', pendingIncomingCall: state.pending,
      EMPTY_DRAFT: { customer: { phone: '', name: '', email: '' } },
      confirmClearDraft: async () => { state.confirmClears = (state.confirmClears ?? 0) + 1; return state.confirmAnswer ?? true; },
      getApiContextRevision: () => state.apiRevision, getAdminSessionRevision: () => state.sessionRevision,
      setNoteInput() {}, setCallDraftGeneration() {}, setNoteSynced() {}, setDuplicateAck() {},
      quoteActions: { setMessage() {} }, locationShare: { setMessage() {} },
      incomingCaller: state.caller,
      incomingCallerScope: state.scope,
      incomingCallPopup: state.popup,
      dismissedCallerHistoryPopupKey: state.dismissedHistory,
      incomingCallerHistory: state.history,
      incomingCallerRef: callerRef,
      phoneInputRef: phoneRef,
      phoneFocusedRef: { current: state.focused },
      incomingCallHasSavedBooking: Boolean(state.draft.quickBookingId),
      api: { hasAdminToken: true },
      canAutofillIncomingPhone: phoneHelpers.canAutofillIncomingPhone,
      normalizePhoneForWhatsApp: moneyHelpers.normalizePhoneForWhatsApp,
      setIncomingCaller: (value) => { state.caller = value; },
      setIncomingCallPopup: (value) => { state.popup = typeof value === 'function' ? value(state.popup) : value; },
      setDismissedCallerHistoryPopupKey: (value) => { state.dismissedHistory = value; },
      setPendingIncomingCall: (value) => { state.pending = value; },
      ...waitingHelpers,
      waitingCallers: state.waiting ?? [],
      setWaitingCallers: (value) => { state.waiting = typeof value === 'function' ? value(state.waiting ?? []) : value; },
      setPhoneInput: (value) => { state.phone = value; },
      setPhoneSynced: (value) => { state.synced = value; },
      setEditingStage: (value) => { state.editingStages.push(value); },
      update: (patch) => { state.updates.push(patch); state.draft = { ...state.draft, ...patch }; },
      View: 'View', HeaderIncomingCallPopup: 'HeaderIncomingCallPopup',
      styles: { incomingCallNotificationLayer: {}, stepStack: {} }, insets: { top: 47, left: 0, right: 0 },
    };
    for (const name of ['activeIncomingCaller', 'incomingCallNoticesVisible', 'callerHistoryPopupKey', 'draftHasContent']) {
      globals[name] = evaluate(declaration(name), globals);
    }
    for (const name of ['handleDismissIncomingCallPopup', 'handleDismissCallerHistoryPopup', 'handleDismissIncomingCaller', 'handleIncomingCall', 'handleMoreIncomingCalls', 'handleResetIncomingCallers', 'handleClear', 'handleUseIncomingNumber', 'handleNewBookingForCaller']) {
      globals[name] = callback(name, globals);
    }
    return globals;
  }
  return {
    state, phoneRef,
    receive(value) { context().handleIncomingCall(value); },
    popups() { return [evaluate(layer, context()).props.children].flat().filter(Boolean); },
    listenOptions() { return hookOptions('useIncomingPhoneCall', context()); },
    historyOptions() { return hookOptions('useIncomingCallerHistory', context()); },
    dismissCaller() { context().handleDismissIncomingCaller(); },
    clearDraft() { context().handleClear(); },
    useNumber() { context().handleUseIncomingNumber(); },
    newBookingForCaller() { return context().handleNewBookingForCaller(); },
    offer() { return evaluate(offerElement, context()); },
  };
}

const offers = nodes((node) => ts.isJsxElement(node) && node.openingElement.attributes.properties.some((attribute) => (
  ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'testID'
  && ts.isStringLiteral(attribute.initializer) && attribute.initializer.text === 'incoming-call-offer'
)));
assert.equal(offers.length, 1, 'One caller offer');
const offerElement = offers[0];
const enclosingComponent = (node) => {
  for (let parent = node.parent; parent; parent = parent.parent) if (ts.isFunctionDeclaration(parent)) return parent.name.getText(source);
  return null;
};

function popup(harness, variant = 'call') {
  return harness.popups().find((item) => (item.props.variant ?? 'call') === variant);
}

test('notification layer is fixed outside scrolling and keyboard avoidance, below safe-area insets', () => {
  const ancestors = [];
  for (let parent = layer.parent; parent; parent = parent.parent) {
    if (ts.isJsxElement(parent)) ancestors.push(parent.openingElement.tagName.getText(source));
  }
  assert.ok(ancestors.includes('SafeAreaView'));
  assert.equal(ancestors.includes('ScrollView'), false, 'Scrolling the form must not hide the four-second banners');
  assert.equal(ancestors.includes('KeyboardAvoidingView'), false, 'Keyboard movement must not shift the banner layer');

  const stylesInitializer = declaration('styles');
  const stylesObject = stylesInitializer.arguments[0];
  const namedStyle = (name) => evaluate(stylesObject.properties.find((property) => property.name?.getText(source) === name).initializer);
  const notificationStyle = namedStyle('incomingCallNotificationLayer');
  assert.equal(notificationStyle.position, 'absolute');
  assert.ok(notificationStyle.zIndex > 1, 'Notification layer must paint above the form');
  const tree = evaluate(layer, {
    View: 'View', styles: { incomingCallNotificationLayer: notificationStyle },
    insets: { top: 47, left: 11, right: 13 }, incomingCallPopup: null, activeIncomingCaller: null,
  });
  assert.equal(tree.props.pointerEvents, 'none', 'Brief notices must not intercept booking controls');
  const offsets = tree.props.style[1];
  assert.ok(offsets.top > 47);
  assert.ok(offsets.left >= 11 && offsets.right >= 13);
});

test('history has its own render lifetime after call banner expiry and lookup completion', () => {
  const h = screenHarness(); const incoming = call(); h.receive(incoming);
  assert.equal(h.popups().length, 1);
  assert.equal(popup(h, 'history'), undefined, 'Do not spend the history notice lifetime waiting for its lookup');
  popup(h).props.onDismiss(incoming.callId);
  assert.equal(h.popups().length, 0);
  assert.equal(h.state.caller.call, incoming, 'Call banner expiry must retain customer history context');
  h.state.history = { status: 'found', matches: [{ customer: { name: 'Returning customer' } }] };
  const historyPopup = popup(h, 'history');
  assert.ok(historyPopup, 'Late lookup results still receive an independently mounted history notice');
  assert.equal(historyPopup.props.call, incoming);
  assert.equal(historyPopup.props.history, h.state.history);
  historyPopup.props.onDismiss(incoming.callId);
  assert.equal(h.popups().length, 0);
  assert.equal(h.state.caller.call, incoming, 'History notice expiry must retain the persistent history card');
  h.state.history = { ...h.state.history };
  assert.equal(h.popups().length, 0, 'Lookup rerenders must not reopen a dismissed history notice');
});

test('dismissing history leaves the call banner intact; a new caller gets distinct notice keys', () => {
  const h = screenHarness({ history: { status: 'found', matches: [] } });
  h.receive(call('one'));
  const firstKeys = h.popups().map((item) => item.key);
  popup(h, 'history').props.onDismiss('one');
  assert.ok(popup(h)); assert.equal(popup(h, 'history'), undefined);
  h.receive(call('two'));
  assert.equal(h.popups().length, 2);
  for (const item of h.popups()) assert.equal(firstKeys.includes(item.key), false);
  h.dismissCaller();
  assert.equal(h.popups().length, 0, 'Explicit caller dismissal removes both notices and the persistent context');
});

for (const status of ['not_found', 'unavailable']) {
  test(`a settled ${status} lookup receives the separate history notice`, () => {
    const h = screenHarness(); h.receive(call());
    h.state.history = { status, matches: [] };
    assert.equal(popup(h, 'history').props.history.status, status);
  });
}

test('operator modal and booking alert visibility pauses both notices without remounting them', () => {
  const h = screenHarness({ history: { status: 'found', matches: [] } }); h.receive(call());
  const initialKeys = h.popups().map((item) => item.key);
  for (const [key, value, restore] of [
    ['operatorModalActive', true, false], ['urgentPopupOpen', true, false],
    ['driverJourneys', { visible: true }, { visible: false }],
  ]) {
    h.state[key] = value;
    assert.equal(h.popups().length, 2, 'Paused notices stay mounted to preserve their remaining visible time');
    assert.deepEqual(h.popups().map((item) => item.key), initialKeys);
    assert.ok(h.popups().every((item) => item.props.visible === false));
    h.state[key] = restore;
    assert.deepEqual(h.popups().map((item) => item.key), initialKeys);
    assert.ok(h.popups().every((item) => item.props.visible === true));
  }
});

test('a call fills an empty booking on every step, without moving the operator', () => {
  for (const activeStage of ['CUSTOMER', 'LOCATION', 'TYRE', 'PRICE', 'PAYMENT']) {
    const h = screenHarness({ activeStage }); const incoming = call(activeStage);
    h.receive(incoming);
    assert.equal(h.state.caller.call, incoming);
    assert.equal(popup(h).props.call, incoming);
    assert.equal(h.historyOptions().enabled, true);
    assert.equal(h.historyOptions().call, incoming);
    assert.equal(h.state.draft.customer.phone, incoming.phone, `${activeStage} must fill the phone box`);
    assert.equal(h.state.phone, incoming.phone); assert.equal(h.phoneRef.current, incoming.phone);
    assert.equal(h.state.updates.length, 1); assert.equal(h.state.synced, true);
    assert.equal(h.state.pending, null);
    assert.equal(h.state.editingStages.length, 0, 'The operator stays on the step they are using');
    assert.equal(JSON.stringify(h.state.notices), JSON.stringify([{ kind: 'ok', text: `Caller number added: ${incoming.phone}` }]));
  }
});

test('a call behind an open screen or alert still fills an empty booking', () => {
  for (const overrides of [{ operatorModalActive: true }, { urgentPopupOpen: true }, { driverJourneys: { visible: true } }]) {
    const h = screenHarness({ activeStage: 'LOCATION', ...overrides }); const incoming = call();
    h.receive(incoming);
    assert.equal(h.state.draft.customer.phone, incoming.phone);
    assert.ok(popup(h), 'The notice waits, paused, until the screen is visible again');
  }
});

test('a booking that may be another customer\'s, a typed number, a focused box and a saved booking are only offered the number', () => {
  for (const overrides of [
    { draft: blankDraft({ customer: { name: 'WhatsApp customer' } }) },
    { draft: blankDraft({ location: { address: '1 High Street', lat: 55.8 } }) },
    { draft: blankDraft({ tyreLines: [{ size: '205/55/R16', quantity: 1 }] }) },
    { draft: blankDraft({ note: 'Walk-in' }) },
    { focused: true },
    { phone: '+447700900456', draft: blankDraft({ customer: { phone: '+447700900456' } }) },
    { draft: blankDraft({ quickBookingId: 'already-saved' }) },
  ]) {
    const h = screenHarness({ activeStage: 'LOCATION', ...overrides }); const originalDraft = JSON.stringify(h.state.draft);
    const incoming = call(); h.receive(incoming);
    assert.equal(h.state.updates.length, 0); assert.equal(h.state.editingStages.length, 0);
    assert.equal(JSON.stringify(h.state.draft), originalDraft);
    assert.equal(h.state.pending, incoming, 'The caller number is offered instead');
    assert.equal(h.state.notices.length, 0);
    assert.ok(popup(h), 'Protected drafts still receive incoming-call notices');
  }
});

test('the caller offer shows on every step: use it here, start a new booking for the caller, or dismiss', () => {
  const buttons = (tree) => [tree.props.children].flat(3).filter((item) => item && item.type === 'AppButton');
  const labels = (tree) => buttons(tree).map((item) => item.props.label);
  const h = screenHarness({ activeStage: 'PRICE', draft: blankDraft({ customer: { name: 'Other customer' } }) });
  const incoming = call(); h.receive(incoming);
  const unsaved = h.offer();
  assert.deepEqual(labels(unsaved), ['Use caller number in this booking', 'New booking for this caller', 'Dismiss']);
  const banner = [unsaved.props.children].flat(3).find((item) => item && item.type === 'StatusBanner');
  assert.equal(banner.props.message, `Caller ${incoming.phone} was not added to this booking.`);
  buttons(unsaved).find((item) => item.props.label === 'Dismiss').props.onPress();
  assert.equal(h.state.pending, null);
  const saved = screenHarness({ activeStage: 'PAYMENT', draft: blankDraft({ quickBookingId: 'saved' }) });
  saved.receive(call());
  assert.deepEqual(labels(saved.offer()), ['New booking for this caller', 'Dismiss'], 'A saved booking keeps its number');
  assert.equal(enclosingComponent(offerElement), 'AssistedChatScreen', 'Rendered by the screen, so on every step');
  const phoneInput = nodes((node) => ts.isJsxAttribute(node) && node.name.getText(source) === 'testID'
    && ts.isStringLiteral(node.initializer) && node.initializer.text === 'customer-phone-input');
  assert.equal(enclosingComponent(phoneInput[0]), 'ActiveStageContent', 'The Customer step is a different component');
  assert.equal(evaluate(declaration('CALLER_OFFER_WINDOW_MS')), 5 * 60_000);
});

test('using the caller number works on any step and leaves the booking\'s other details', () => {
  const h = screenHarness({ activeStage: 'LOCATION', draft: blankDraft({ customer: { name: 'Caller who gave a name' } }) });
  const incoming = call(); h.receive(incoming);
  h.useNumber();
  assert.equal(h.state.draft.customer.phone, incoming.phone);
  assert.equal(h.state.draft.customer.name, 'Caller who gave a name');
  assert.equal(h.state.pending, null);
  assert.equal(h.state.notices.at(-1).text, `Caller number added: ${incoming.phone}`);
});

test('"New booking for this caller" asks, clears the booking on screen and starts one with that number', async () => {
  const h = screenHarness({ activeStage: 'PAYMENT', draft: blankDraft({ customer: { phone: '+447700900456', name: 'Earlier customer' }, quickBookingId: 'earlier' }) });
  const incoming = { ...call(), ledgerId: 'a'.repeat(64) }; h.receive(incoming);
  assert.equal(h.state.draft.customer.phone, '+447700900456', 'The earlier booking is left alone');
  assert.equal(h.state.pending, incoming);
  await h.newBookingForCaller();
  assert.equal(h.state.confirmClears, 1);
  assert.equal(h.state.clears, 1);
  assert.equal(h.state.draft.customer.phone, incoming.phone);
  assert.equal(h.state.draft.customer.name, '');
  assert.equal(h.state.draft.quickBookingId, undefined);
  assert.equal(h.state.phone, incoming.phone); assert.equal(h.phoneRef.current, incoming.phone);
  assert.equal(JSON.stringify(h.state.draft.incomingCallSource),
    JSON.stringify({ ledgerId: incoming.ledgerId, phone: incoming.phone, scope: 'tyrerescue:1:1' }));
  assert.equal(h.state.pending, null);
  assert.equal(h.state.notices.at(-1).text, `New booking for caller ${incoming.phone}`);
});

test('"New booking for this caller" does nothing if cancelled, or if another call or account change came during the question', async () => {
  const earlier = () => ({ activeStage: 'PAYMENT', draft: blankDraft({ customer: { phone: '+447700900456', name: 'Earlier' }, quickBookingId: 'earlier' }) });
  const cases = [
    ['cancelled', () => {}, (h) => { h.state.confirmAnswer = false; }],
    ['another caller arrived', (h) => { const before = h.state.pending; h.receive({ ...call('other'), phone: '+447700900789' }); h.state.pending = before; }],
    ['the caller was dismissed', (h) => { const before = h.state.pending; h.dismissCaller(); h.state.pending = before; }],
    ['the account changed', (h) => { h.state.sessionRevision += 1; }],
  ];
  for (const [label, change, before = () => {}] of cases) {
    const h = screenHarness(earlier());
    h.receive(call()); before(h);
    const question = h.newBookingForCaller(); change(h); await question;
    assert.equal(h.state.clears, 0, label);
    assert.equal(h.state.draft.customer.phone, '+447700900456', label);
  }
});

test('a plain Clear or quick-entry new draft never brings back the last caller\'s number', () => {
  const h = screenHarness({ activeStage: 'PAYMENT', draft: blankDraft({ customer: { phone: '+447700900456', name: 'Earlier' }, quickBookingId: 'earlier' }) });
  h.receive(call());
  h.clearDraft();
  assert.equal(h.state.clears, 1);
  assert.equal(h.state.draft.customer.phone, '');
  assert.equal(h.state.phone, '');
  assert.equal(h.state.updates.length, 0);
});

test('listener stays enabled across booking stages and presentation gates, with hydration and project isolation', () => {
  const h = screenHarness();
  for (const activeStage of ['CUSTOMER', 'LOCATION', 'TYRE', 'PAYMENT', 'DISPATCHED']) {
    h.state.activeStage = activeStage;
    h.state.operatorModalActive = true; h.state.urgentPopupOpen = true; h.state.driverJourneys.visible = true;
    assert.equal(h.listenOptions().enabled, true, `${activeStage} must not stop receiving calls`);
  }
  h.state.hydrated = false; assert.equal(h.listenOptions().enabled, false);
  h.state.hydrated = true; h.state.activeProjectId = 'other-project'; assert.equal(h.listenOptions().enabled, false);
  h.state.activeProjectId = null; assert.equal(h.listenOptions().enabled, true);
});

test('switching account or project scope cannot render the previous caller notices', () => {
  const h = screenHarness({ history: { status: 'found', matches: [] } }); h.receive(call());
  assert.equal(h.popups().length, 2);
  h.state.scope = 'tyrerescue:1:2';
  assert.equal(h.popups().length, 0);
  assert.equal(h.historyOptions().call, null);
});
