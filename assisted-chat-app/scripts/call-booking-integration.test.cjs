const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Quick entry replaced the call-review card on the booking screen. These tests
// pin the screen wiring: the local patch handler and where the card renders.
const src = path.join(__dirname, '../src');
const screenSource = fs.readFileSync(path.join(src, 'components/AssistedChatScreen.tsx'), 'utf8');
const screen = ts.createSourceFile('screen.tsx', screenSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

let callback;
const functions = {};
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(screen) === 'handleQuickEntryPatch') {
    callback = node.initializer.arguments[0].getText(screen);
  }
  if (ts.isFunctionDeclaration(node) && node.name) functions[node.name.text] = node.getText(screen);
  ts.forEachChild(node, visit);
}
visit(screen);
assert.ok(callback, 'Quick entry must be connected to the booking screen through handleQuickEntryPatch');
const compiledCallback = ts.transpileModule(`(${callback})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness(phone = '+447700900123') {
  const state = { updates: [], phoneInputs: [], phoneSynced: [], notes: [], acknowledgements: [], stages: [] };
  const phoneInputRef = { current: phone };
  const apply = vm.runInNewContext(compiledCallback, {
    Object,
    phoneInputRef,
    update(patch) { state.updates.push(patch); },
    setPhoneInput(value) { state.phoneInputs.push(value); },
    setPhoneSynced(value) { state.phoneSynced.push(value); },
    setNoteInput(value) { state.notes.push(value); },
    setDuplicateAck(value) { state.acknowledgements.push(value); },
    setEditingStage(value) { state.stages.push(value); },
  });
  return { state, apply, phoneInputRef };
}

test('a quick-entry patch updates the local draft and keeps the phone and note inputs in sync', () => {
  const { state, apply, phoneInputRef } = harness();
  const patch = { customer: { name: 'A', phone: '07700900999', email: '' }, note: 'N' };
  apply(patch);
  assert.equal(state.updates.length, 1);
  assert.equal(state.updates[0], patch);
  assert.equal(phoneInputRef.current, '07700900999');
  assert.deepEqual(state.phoneInputs, ['07700900999']);
  assert.deepEqual(state.phoneSynced, [true]);
  assert.deepEqual(state.notes, ['N']);
  assert.deepEqual(state.acknowledgements, [false]);
  assert.deepEqual(state.stages, [null]);
});

test('the same phone is not written back to the phone input', () => {
  const { state, apply, phoneInputRef } = harness('+447700900123');
  apply({ customer: { name: 'A', phone: '+447700900123', email: '' } });
  assert.equal(state.updates.length, 1);
  assert.equal(phoneInputRef.current, '+447700900123');
  assert.deepEqual(state.phoneInputs, []);
  assert.deepEqual(state.phoneSynced, []);
  assert.deepEqual(state.notes, []);
  assert.deepEqual(state.stages, [null]);
});

test('an empty patch changes nothing but still releases a pinned stage', () => {
  const { state, apply } = harness();
  apply({});
  assert.equal(state.updates.length, 0);
  assert.deepEqual(state.phoneInputs, []);
  assert.deepEqual(state.notes, []);
  assert.deepEqual(state.acknowledgements, []);
  assert.deepEqual(state.stages, [null]);
});

test('the Quick entry card renders above the customer card and the call-review card is gone', () => {
  const body = functions.AssistedChatScreen;
  assert.ok(body, 'AssistedChatScreen function not found');
  const composerAt = body.indexOf('<QuickEntryComposer');
  const audienceAt = body.indexOf('<CustomerAudienceCard');
  assert.ok(composerAt > 0, 'QuickEntryComposer must render inside AssistedChatScreen');
  assert.ok(audienceAt > composerAt, 'QuickEntryComposer must render before CustomerAudienceCard');
  assert.ok(body.includes('key={`quick-entry:${callAssistKey}`}'));
  assert.ok(!screenSource.includes('CallBookingReviewCard'));
  assert.ok(!screenSource.includes('handleApplyCallReview'));
  assert.ok(functions.ActiveStageContent, 'ActiveStageContent function not found');
  assert.ok(!functions.ActiveStageContent.includes('QuickEntryComposer'));
});

test('Quick entry code has no save, send, payment-link or dispatch capability', () => {
  const files = [
    ...fs.readdirSync(path.join(src, 'lib'))
      .filter((name) => /^quick-entry-.*\.ts$/.test(name))
      .map((name) => path.join(src, 'lib', name)),
    path.join(src, 'hooks/useQuickEntry.ts'),
    path.join(src, 'components/QuickEntryComposer.tsx'),
  ];
  assert.ok(files.length >= 6);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /saveQuote|confirmQuote|sendQuote|requestLink|finalize|retryPaymentLink|\bdispatch\./, path.basename(file));
  }
});
