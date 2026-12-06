const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Missing booking fields turn yellow only after a Quick entry run in the same
// draft. These tests pin the screen wiring at source level.
const src = path.join(__dirname, '../src');
const read = (relative) => fs.readFileSync(path.join(src, relative), 'utf8');
const screenSource = read('components/AssistedChatScreen.tsx');
const screen = ts.createSourceFile('screen.tsx', screenSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const declarations = {};
const functions = {};
let stepProgress = null;
(function visit(node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declarations[node.name.text] = node;
  if (ts.isFunctionDeclaration(node) && node.name) functions[node.name.text] = node.getText(screen);
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(screen) === 'OperatorStepProgress') stepProgress = node;
  ts.forEachChild(node, visit);
})(screen);

function jsxAttribute(element, name) {
  const property = element.attributes.properties.find((item) => ts.isJsxAttribute(item) && item.name.getText(screen) === name);
  return property?.initializer && ts.isJsxExpression(property.initializer) ? property.initializer.expression.getText(screen) : null;
}

test('the highlight is scoped to the draft in which Quick entry wrote a patch', () => {
  assert.match(screenSource, /useState<string \| null>\(null\);/);
  const missing = declarations.quickEntryMissing?.getText(screen) ?? '';
  assert.match(missing, /quickEntryAttentionKey === callAssistKey \? getDraftMissingFields\(draft\) : null/);
  // handleQuickEntryPatch stays unchanged (call-booking-integration runs it in a vm).
  assert.doesNotMatch(declarations.handleQuickEntryPatch.getText(screen), /setQuickEntryAttentionKey/);
});

test('applyPatch marks the current draft before applying the patch', () => {
  const memo = declarations.quickEntryBindings.initializer.arguments[0].getText(screen);
  const compiled = ts.transpileModule(`(${memo})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const order = [];
  const make = vm.runInNewContext(compiled, {
    callAssistKeyRef: { current: 'tyrerescue:1:1:3' },
    draftRef: { current: {} },
    quickEntryBusyRef: { current: null },
    price: { priceDraft: () => null },
    api: { hasAdminToken: true },
    getApiContextRevision: () => 1,
    getAdminSessionRevision: () => 1,
    setQuickEntryAttentionKey: (key) => order.push(['mark', key]),
    handleQuickEntryPatch: (patch) => order.push(['patch', patch]),
  });
  const bindings = make();
  const patch = { note: 'N' };
  bindings.applyPatch(patch);
  assert.deepEqual(order.map(([kind]) => kind), ['mark', 'patch']);
  assert.equal(order[0][1], 'tyrerescue:1:1:3');
  assert.equal(order[1][1], patch);
});

test('the stepper and the stage inputs receive the missing fields', () => {
  assert.ok(stepProgress, 'OperatorStepProgress not found');
  assert.equal(jsxAttribute(stepProgress, 'attention'), 'quickEntryStepAttention');
  const stage = functions.ActiveStageContent;
  assert.ok(stage.includes("quickEntryMissing?.has('name') && styles.inputMissing"));
  assert.ok(stage.includes("quickEntryMissing?.has('phone') && styles.inputMissing"));
  assert.ok(stage.includes("missing={Boolean(quickEntryMissing?.has('location'))}"));
  assert.ok(stage.includes("missing={Boolean(quickEntryMissing?.has('tyre'))}"));
  assert.ok(stage.includes('<DeferredLocationSection'));
  assert.ok(!/from '\.\/LocationSection'/.test(screenSource), 'LocationSection stays deferred');
});

test('a missing nut removal charge, booking time and an unsent location link are yellow too', () => {
  const stage = functions.ActiveStageContent;
  assert.ok(stage.includes("quickEntryMissing?.has('lockingNutCharge') ? styles.missingBlock : null"));
  assert.ok(stage.includes('<LockingWheelNutSection draft={draft} update={update} />'));
  assert.ok(screenSource.includes("quickEntryMissing?.has('slot') ? styles.missingBlock : null"));
  assert.ok(screenSource.indexOf("quickEntryMissing?.has('slot')") < screenSource.indexOf('<BookingScheduleCard'));
  assert.match(screenSource, /missingBlock: \{ borderWidth: 1, borderColor: colors\.warningBorder, backgroundColor: colors\.warningBg/);
  // 'Ask customer' chosen but no link sent: the notice sits outside the method === 'address' branch.
  const location = read('components/LocationSection.tsx');
  const notice = location.indexOf("missing && !bookingSaved && draft.location.method === 'link'");
  assert.ok(notice > 0 && notice < location.indexOf("draft.location.method === 'address' ? ("));
  assert.match(location, /missingNotice: \{ borderWidth: 1, borderColor: colors\.warningBorder, backgroundColor: colors\.warningBg/);
});

test('yellow uses the theme warning tokens', () => {
  const step = read('components/workflow/OperatorStepProgress.tsx');
  assert.match(step, /attention\?\.\[step\.id\]/);
  assert.match(step, /\$\{stepAttention \?\? STATUS_LABELS\[step\.status\]\}/);
  for (const file of ['components/workflow/OperatorStepProgress.tsx', 'components/QuickEntryComposer.tsx', 'components/LocationSection.tsx', 'components/TyreSelectionSection.tsx']) {
    const text = read(file);
    assert.match(text, /colors\.warningBg/, file);
    assert.match(text, /colors\.warningBorder/, file);
  }
  assert.match(screenSource, /inputMissing: \{ borderColor: colors\.warningBorder, backgroundColor: colors\.warningBg \}/);
});

test('the composer renders the live checklist and the Understood rows from the pure helper', () => {
  const composer = read('components/QuickEntryComposer.tsx');
  assert.match(composer, /from '@\/lib\/quick-entry-fields'/);
  assert.ok(composer.includes('testID={`quick-entry-live-${field.key}`}'));
  assert.ok(composer.includes('testID={`quick-entry-row-${field.key}`}'));
  assert.ok(composer.includes('accessibilityLabel={getQuickEntryFieldAccessibilityLabel(field)}'));
  const hook = read('hooks/useQuickEntry.ts');
  assert.match(hook, /LIVE_PARSE_DELAY_MS = 250/);
  assert.match(hook, /liveParse: text\.trim\(\) \?/);
  // The live parse is local: the effect calls no search, slot or price function.
  const effect = hook.slice(hook.indexOf('useEffect(() => {\n    const input = text;'), hook.indexOf('const execute'));
  assert.doesNotMatch(effect, /SEARCH|loadSlots|priceDraft|api\./);
});
