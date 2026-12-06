const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Owner's rule (6 Dec 2026): only the tyre size and the postcode are required.
// Name, phone, email and vehicle are optional, so a value the server would
// reject is left out of the request instead of failing the price or booking.
function loadTs(relative, dependencies = {}, globals = {}) {
  const filename = path.join(__dirname, '..', 'src', relative);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, { Intl, ...globals }, { filename })((name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  }, loaded, loaded.exports);
  return loaded.exports;
}

const money = loadTs('lib/money.ts');
const fields = loadTs('lib/optional-customer-fields.ts', { './money': money });
const read = (relative) => fs.readFileSync(path.join(__dirname, '..', 'src', relative), 'utf8');

test('phone: a usable number is sent as the server stores it; a half-typed or empty one is left out', () => {
  assert.equal(fields.sendableCustomerPhone('07700 900123'), '07700900123');
  assert.equal(fields.sendableCustomerPhone('+44 (0) 7700-900123'), '+447700900123');
  assert.equal(fields.sendableCustomerPhone('0044 7700 900123'), '+447700900123');
  assert.equal(fields.sendableCustomerPhone('0141'), null, 'four digits: the server would reject it');
  assert.equal(fields.sendableCustomerPhone(''), null);
  assert.equal(fields.sendableCustomerPhone('   '), null);
  assert.equal(fields.sendableCustomerPhone(null), null);
  assert.equal(fields.sendableCustomerPhone('call me'), null);
  assert.equal(fields.sendableCustomerPhone('1'.repeat(21)), null, 'over 20 digits');
  assert.equal(fields.sendableCustomerPhone('1'.repeat(20)), '1'.repeat(20));
});

test('email: a valid one is sent normalised; a half-typed one is left out', () => {
  assert.equal(fields.sendableCustomerEmail(' Sarah@Example.co.uk. '), 'sarah@example.co.uk');
  assert.equal(fields.sendableCustomerEmail('mailto:jim@x.com'), 'jim@x.com');
  for (const bad of ['', 'sarah@', 'sarah@gmail', '@x.com', 'a..b@x.com', 'not an email', null, undefined]) {
    assert.equal(fields.sendableCustomerEmail(bad), null, String(bad));
  }
});

test('name: trimmed, or null when empty', () => {
  assert.equal(fields.sendableCustomerName('  John Smith '), 'John Smith');
  assert.equal(fields.sendableCustomerName('   '), null);
  assert.equal(fields.sendableCustomerName('x'.repeat(300)).length, 255);
});

test('vehicle: kept within the server limits, otherwise left out', () => {
  const ok = { registrationNumber: 'AB12CDE', make: 'Ford', model: 'Focus' };
  assert.equal(fields.sendableVehicle(ok), ok);
  assert.equal(fields.sendableVehicle(null), null);
  assert.equal(fields.sendableVehicle({ ...ok, registrationNumber: 'AB12CDEFGHI' }), null);
  assert.equal(fields.sendableVehicle({ ...ok, make: 'x'.repeat(101) }), null);
  assert.equal(fields.sendableVehicle({ ...ok, model: null }).model, null);
});

test('a later update never quietly keeps an older name or phone: empty or unusable becomes the placeholder', () => {
  assert.equal(fields.customerPhoneForUpdate(''), fields.PLACEHOLDER_CUSTOMER_PHONE, 'cleared: the old number is replaced');
  assert.equal(fields.customerPhoneForUpdate('   '), fields.PLACEHOLDER_CUSTOMER_PHONE);
  assert.equal(fields.customerNameForUpdate(''), fields.PLACEHOLDER_CUSTOMER_NAME, 'cleared: the old name is replaced');
  assert.equal(fields.customerNameForUpdate('  Sarah  '), 'Sarah');
  assert.equal(fields.customerPhoneForUpdate('07700 900123'), '07700900123');
  assert.equal(fields.customerPhoneForUpdate('0770'), fields.PLACEHOLDER_CUSTOMER_PHONE);
  assert.equal(fields.customerPhoneForUpdate('07700 900456 / 07700 900789'), fields.PLACEHOLDER_CUSTOMER_PHONE, '22 digits');
  assert.equal(fields.isUnusableCustomerPhone('0770'), true);
  assert.equal(fields.isUnusableCustomerPhone(''), false);
  assert.equal(fields.isUnusableCustomerPhone('07700 900123'), false);
  assert.equal(fields.isUnusableCustomerEmail('john@gmail'), true);
  assert.equal(fields.isUnusableCustomerEmail(''), false);
  assert.equal(fields.isUnusableCustomerEmail('john@gmail.com'), false);
});

test('the Customer step warns, without blocking, when a typed phone or email will not be saved', () => {
  const screen = read('components/AssistedChatScreen.tsx');
  assert.match(screen, /contactFocus !== 'phone' && isUnusableCustomerPhone\(draft\.customer\.phone\)/);
  assert.match(screen, /contactFocus !== 'email' && isUnusableCustomerEmail\(draft\.customer\.email\)/);
  assert.ok(screen.includes('testID="customer-phone-unusable"'));
  assert.ok(screen.includes('testID="customer-email-unusable"'));
});

test('the price, quote and booking requests use the optional-field guards', () => {
  const price = read('hooks/useAssistedChatPrice.ts');
  assert.match(price, /sendableCustomerName\(draft\.customer\.name\) \?\? PLACEHOLDER_NAME/);
  assert.match(price, /sendableCustomerPhone\(draft\.customer\.phone\) \?\? PLACEHOLDER_PHONE/);
  assert.match(price, /sendableVehicle\(buildAssistedChatVehiclePayload\(draft\)\)/);
  // Without a valid email the confirmation mode never blocks the price.
  assert.match(price, /customerEmailMode: customerEmail \? draft\.customerEmailMode : 'walk_in_customer'/);
  assert.ok(!/draft\.customer\.(name|phone|email)\.trim\(\) \|\|/.test(price), 'no raw customer field is sent');

  const dispatch = read('hooks/useAssistedChatDispatch.ts');
  assert.match(dispatch, /const customerPhone = customerPhoneForUpdate\(draft\.customer\.phone\);/);
  assert.match(dispatch, /const customerName = customerNameForUpdate\(draft\.customer\.name\);/);
  assert.ok(!/customerName \? \{ customerName \}|customerPhone !== undefined/.test(dispatch), 'name and phone always sent');
  assert.match(dispatch, /const customerEmail = sendableCustomerEmail\(draft\.customer\.email\) \?\? '';/);
  assert.match(dispatch, /send_customer_confirmation' && !sendableCustomerEmail\(draft\.customer\.email\)/);

  const quote = read('hooks/useAssistedChatQuoteActions.ts');
  assert.match(quote, /customerPhone: sendableCustomerPhone\(draft\.customer\.phone\),/);
  assert.match(quote, /const customerPhone = customerPhoneForUpdate\(draft\.customer\.phone\);/);
  assert.match(quote, /const customerName = customerNameForUpdate\(draft\.customer\.name\);/);
  assert.ok(!/customerName \? \{ customerName \}|customerPhone !== undefined/.test(quote), 'name and phone always sent');
  assert.match(quote, /const vehicle = sendableVehicle\(buildAssistedChatVehiclePayload\(draft\)\);/);
});

test('the location link never sends raw contact values, and a value typed in the link sheet wins', () => {
  const share = read('hooks/useAssistedChatLocationShare.ts');
  assert.match(share, /sendableCustomerPhone\(typedOr\(contact\?\.phone, draft\.customer\.phone\)\) \?\? PLACEHOLDER_CUSTOMER_PHONE/);
  assert.match(share, /sendableCustomerEmail\(typedOr\(contact\?\.email, draft\.customer\.email\)\) \?\? ''/);
  assert.match(share, /sendableCustomerName\(typedOr\(contact\?\.name, draft\.customer\.name\)\) \?\? PLACEHOLDER_CUSTOMER_NAME/);
  assert.ok(!/contact\?\.phone\?\.trim\(\) \|\| draft/.test(share), 'an unusable typed number never falls back to an older one');
});

test('leaving the Customer step clears a stuck contact focus', () => {
  const screen = read('components/AssistedChatScreen.tsx');
  assert.match(screen, /const contactFieldsShown = activeStage === 'CUSTOMER' && !draft\.bookingTimingNeedsReview;/);
  assert.match(screen, /if \(!contactFieldsShown\) setContactFocus\(null\);/);
  assert.match(screen, /if \(contactFieldsShown\) return;\s*phoneFocusedRef\.current = false;/);
});
