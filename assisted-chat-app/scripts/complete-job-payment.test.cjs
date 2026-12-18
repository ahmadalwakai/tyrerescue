const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

function loadSource(relative) {
  const filename = path.join(__dirname, '../src', relative);
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(() => { throw new Error('no dependencies'); }, module, module.exports);
  return module.exports;
}

const { amountDueAtCompletion, completionPaymentRequest } = loadSource('lib/complete-job-payment.ts');
const modal = fs.readFileSync(path.join(__dirname, '../src/components/AdminBookingsModal.tsx'), 'utf8');

test('asks how the customer paid only when the server says the job is not paid', () => {
  assert.equal(amountDueAtCompletion({ isFullyPaid: false, totalPence: 16000, paidPence: null }), 16000);
  assert.equal(amountDueAtCompletion({ isFullyPaid: false, totalPence: 22558, paidPence: 4512 }), 18046);
  assert.equal(amountDueAtCompletion({ isFullyPaid: true, totalPence: 16000, paidPence: 16000 }), null);
  // An older server sends no isFullyPaid: Complete Job works as before.
  assert.equal(amountDueAtCompletion({ totalPence: 16000, paidPence: null }), null);
  assert.equal(amountDueAtCompletion(undefined), null);
  assert.equal(amountDueAtCompletion({ isFullyPaid: false, totalPence: null, paidPence: null }), null);
  assert.equal(amountDueAtCompletion({ isFullyPaid: false, totalPence: 16000, paidPence: 15999 }), null);
});

test('records cash as cash, card or transfer as a manual payment, and nothing for not paid', () => {
  assert.deepEqual({ ...completionPaymentRequest('cash') }, { kind: 'full', method: 'cash', note: 'Paid in cash on site (asked at Complete Job)' });
  assert.deepEqual({ ...completionPaymentRequest('other') }, { kind: 'full', method: 'other', note: 'Paid by card or bank transfer (asked at Complete Job)' });
  assert.equal(completionPaymentRequest('not_paid'), null);
});

test('Complete Job asks before completing, records the payment first, and stops if that fails', () => {
  const ask = modal.indexOf("'How did the customer pay?'");
  assert.ok(ask > 0, 'the question is in the Complete Job flow');
  for (const label of ["'Cash'", "'Card or bank transfer'", "'Not paid yet'", "'Cancel'"]) {
    assert.ok(modal.indexOf(label, ask) > ask, `${label} is offered`);
  }
  const flow = modal.slice(modal.indexOf('async function completeWithPayment'), modal.indexOf('function handleCompleteOneStep'));
  assert.ok(flow.indexOf('/manual-payment') < flow.indexOf("handleStatusChange("), 'the payment is recorded before the job is completed');
  assert.match(flow, /catch \(err\) \{[^}]*setActionLoading\(false\);\s*return;/, 'a failed payment record does not complete the job');
  assert.match(flow, /\{ unpaidAtCompletion: true \}/, '"not paid yet" is sent to the server');
});
