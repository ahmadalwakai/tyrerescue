const assert = require('node:assert/strict');
const test = require('node:test');
const { loadSource, settle } = require('./chat-modals.test.cjs');

const schedule = loadSource('lib/booking-schedule.ts', {});
const workflow = loadSource('lib/assisted-chat-workflow.ts', { './geo': loadSource('lib/geo.ts', {}), './booking-schedule': schedule });
const report = loadSource('lib/customer-tyre-report.ts', { './assisted-chat-workflow': workflow });
const plain = (value) => JSON.parse(JSON.stringify(value));

function draft(extra = {}) {
  return {
    bookingType: 'emergency', scheduledAt: null,
    customer: { name: 'Sam', phone: '+447700900123', email: '' },
    location: { method: 'link', address: 'Test street', lat: 55.86, lng: -4.25, postcode: 'G1 1AA', link: 'https://example.test/locate/x', whatsappLink: null, status: 'received' },
    serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', quantity: 2 })], vehicle: null,
    tyreConfirmedFromSidewall: false, lockingNut: { answer: 'unknown', chargeGbp: null },
    note: '', quickBookingId: 'quick-1', virtualLandlineInteractionId: null, savedQuoteId: null, savedQuoteRef: null,
    quote: null, priceNeedsRefresh: false, manualPriceGbp: null, paymentChoice: null, paymentLink: null,
    dispatchedBookingId: null, dispatchedRefNumber: null, customerEmailMode: 'walk_in_customer', customerTyreReportKey: null, updatedAt: 1,
    ...extra,
  };
}
const sized = (...sizes) => sizes.map((size, index) => workflow.createBookingTyreLine({ id: `tyre-${index + 1}`, size }));
const answer = (extra = {}) => ({ answer: 'size', sizes: ['205/55/R16'], at: '2026-12-14T16:00:00.000Z', ...extra });

test('reads only a well-formed answer from the price breakdown', () => {
  assert.deepEqual(plain(report.readCustomerTyreReport({ total: 1, customerTyreReport: answer() })), answer());
  for (const bad of [null, {}, { customerTyreReport: { ...answer(), answer: 'maybe' } }, { customerTyreReport: { ...answer(), at: '' } },
    { customerTyreReport: { ...answer(), sizes: [1] } }, { customerTyreReport: 'size' }]) {
    assert.equal(report.readCustomerTyreReport(bad), null);
  }
});

test('shows sizes the way they are printed on the tyre', () => {
  assert.equal(report.displayCustomerTyreSize('205/55/R16'), '205/55 R16');
  assert.equal(report.displayCustomerTyreSize('195/75/R16C'), '195/75 R16C');
  assert.equal(report.displayCustomerTyreSize('155/R13'), '155 R13');
  assert.equal(report.listCustomerTyreSizes(['205/55/R16', '225/45/R17']), '205/55 R16 and 225/45 R17');
});

test('fills an empty size, notes the same size, and asks about a different one', () => {
  const plan = (lines, extra) => plain(report.planCustomerTyreReport(draft(lines ? { tyreLines: sized(...lines) } : {}), answer(extra)));
  assert.deepEqual(plan(null), { kind: 'fill', sizes: ['205/55/R16'] });
  assert.deepEqual(plan(['205/55R16']), { kind: 'same', sizes: ['205/55/R16'] });
  assert.deepEqual(plan(['205/55R16', '205/55 R16']), { kind: 'same', sizes: ['205/55/R16'] });
  assert.deepEqual(plan(['225/45 R17']), { kind: 'replace', size: '205/55/R16', draftText: '225/45 R17' });
  // A size the admin is still typing is theirs: shown as typed, never overwritten without asking.
  assert.deepEqual(plan(['205/5']), { kind: 'replace', size: '205/55/R16', draftText: '205/5' });
  // Front and rear differ on the booking: one of them, or neither.
  assert.deepEqual(plan(['205/55 R16', '225/45 R17']), { kind: 'included', sizes: ['205/55/R16'] });
  assert.deepEqual(plan(['195/65 R15', '225/45 R17']), { kind: 'differs', sizes: ['205/55/R16'], draftText: '195/65 R15, 225/45 R17' });
  assert.deepEqual(plain(report.planCustomerTyreReport(draft(), answer({ answer: 'unknown', sizes: [] }))), { kind: 'unknown' });
  assert.deepEqual(plain(report.planCustomerTyreReport(draft({ serviceType: 'assess' }), answer())), { kind: 'none' });
  assert.deepEqual(plain(report.planCustomerTyreReport(draft(), answer({ sizes: ['nonsense'] }))), { kind: 'none' });
});

test('taking the customer\'s size keeps the line, confirms it from the sidewall and clears the old price', () => {
  const quote = { subtotal: 100, vatAmount: 20, total: 120, lineItems: [], distanceKm: 5 };
  const patch = report.customerTyreFillPatch(draft({ quote, savedQuoteId: 'q1', savedQuoteRef: 'Q-1', manualPriceGbp: 99 }), ['205/55/R16']);
  assert.equal(patch.tyreLines.length, 1);
  assert.equal(patch.tyreLines[0].size, '205/55 R16');
  assert.equal(patch.tyreLines[0].quantity, 2);
  assert.equal(patch.tyreLines[0].id, 'tyre-1');
  assert.equal(patch.tyreConfirmedFromSidewall, true);
  assert.equal(patch.quote, null);
  assert.equal(patch.priceNeedsRefresh, true);
  assert.equal(patch.savedQuoteId, null);
  // The admin's own price stays, as through any re-pricing.
  assert.equal('manualPriceGbp' in patch, false);
  assert.equal(workflow.validateBookingTyreLines(patch.tyreLines), null);
  const two = report.tyreLinesWithCustomerSizes(sized('205/55 R16'), ['205/55/R16', '225/45/R17']);
  assert.deepEqual(plain(two.map((line) => line.size)), ['205/55 R16', '225/45 R17']);
  // Using the customer's size changes every line that had the booking's one size.
  const replaced = report.customerTyreReplacePatch(draft({ tyreLines: [...sized('225/45 R17', '225/45 R17'), workflow.createBookingTyreLine({ id: 'tyre-3' })] }), '205/55/R16');
  assert.deepEqual(plain(replaced.tyreLines.map((line) => line.size)), ['205/55 R16', '205/55 R16', '']);
  assert.equal(replaced.tyreConfirmedFromSidewall, true);
});

function harness(initialDraft, responses) {
  const state = { draft: initialDraft, patches: [], notices: [], alerts: [], gets: [], intervals: [], cleared: 0, responses, priceLoading: false };
  let cursor = 0; const slots = []; let pendingEffects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useState(initial) { const index = cursor++; slots[index] ??= { value: typeof initial === 'function' ? initial() : initial }; return [slots[index].value, (next) => { slots[index].value = typeof next === 'function' ? next(slots[index].value) : next; }]; },
    useRef(initial) { const index = cursor++; slots[index] ??= { value: { current: initial } }; return slots[index].value; },
    useCallback(callback, deps) { const index = cursor++; if (!same(slots[index]?.deps, deps)) slots[index] = { value: callback, deps }; return slots[index].value; },
    useEffect(effect, deps) { const index = cursor++; if (!deps || !same(slots[index]?.deps, deps)) pendingEffects.push(() => { slots[index]?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; }); },
  };
  class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } }
  const update = (patch) => { state.patches.push(patch); state.draft = { ...state.draft, ...patch }; };
  const { useAssistedChatLocationShare } = loadSource('hooks/useAssistedChatLocationShare.ts', {
    react,
    'react-native': { Alert: { alert: (...args) => state.alerts.push(args) }, Linking: { openURL: async () => undefined } },
    '@/lib/api': { ApiError, api: { get: async (path) => {
      state.gets.push(path);
      const next = state.responses.length > 1 ? state.responses.shift() : state.responses[0];
      if (next instanceof Error) throw next;
      return next;
    } } },
    '@/lib/booking-schedule': schedule,
    '@/lib/clipboard': { copyToClipboard: async () => true },
    '@/lib/assisted-chat-workflow': workflow,
    '@/lib/pricing-context': { ASSISTED_CHAT_ADMIN_DISTANCE_LIMIT_MILES: 40, getAssistedChatPricingContext: () => 'assisted_chat' },
    '@/lib/customer-tyre-report': report,
    '@/lib/optional-customer-fields': { PLACEHOLDER_CUSTOMER_NAME: 'Customer', PLACEHOLDER_CUSTOMER_PHONE: '+440000000000',
      sendableCustomerEmail: (v) => v || null, sendableCustomerName: (v) => v || null, sendableCustomerPhone: (v) => v || null },
  }, {
    setInterval: (callback, ms) => { state.intervals.push({ callback, ms }); return state.intervals.length; },
    clearInterval: () => { state.cleared += 1; },
  });
  const render = () => {
    cursor = 0; pendingEffects = [];
    const result = useAssistedChatLocationShare({ draft: state.draft, update, onNotice: (notice) => state.notices.push(notice), priceLoading: state.priceLoading });
    state.message = result.message;
    pendingEffects.forEach((effect) => effect());
    return result;
  };
  const tyreInterval = () => state.intervals.find((entry) => entry.ms === 5000);
  return { state, render, tyreInterval, ApiError, unmount() { for (const slot of slots) slot?.cleanup?.(); } };
}
const booking = (priceBreakdown, extra = {}) => ({ booking: { id: 'quick-1', status: 'location_received', locationLat: '55.86', locationLng: '-4.25', locationAddress: null,
  distanceKm: null, totalPrice: null, basePrice: null, locationLinkExpiry: '2099-01-01T00:00:00.000Z', priceBreakdown, ...extra } });

test('after the location, the app fills the customer\'s size into an empty booking and stops checking', async () => {
  const h = harness(draft(), [booking({ total: 1 }), booking({ total: 1, customerTyreReport: answer() })]);
  h.render(); await settle();
  assert.deepEqual(h.state.gets, ['/api/admin/quick-book/quick-1']);
  assert.equal(h.state.patches.length, 0);
  await h.tyreInterval().callback(); await settle();
  assert.equal(h.state.draft.tyreLines[0].size, '205/55 R16');
  assert.equal(h.state.draft.tyreConfirmedFromSidewall, true);
  assert.equal(h.state.draft.customerTyreReportKey, 'quick-1:2026-12-14T16:00:00.000Z');
  assert.deepEqual(plain(h.state.notices), [{ kind: 'ok', text: 'Tyre size from the customer: 205/55 R16.' }]);
  assert.ok(h.state.cleared >= 1);
  const calls = h.state.gets.length;
  await h.tyreInterval().callback(); await settle();
  assert.equal(h.state.gets.length, calls, 'no checks after the size arrived');
  h.unmount();
});

test('an answer already taken is not applied twice, for example after the app restarts', async () => {
  const h = harness(draft({ tyreLines: sized('205/55 R16'), customerTyreReportKey: 'quick-1:2026-12-14T16:00:00.000Z' }), [booking({ customerTyreReport: answer() })]);
  h.render(); await settle();
  assert.equal(h.state.patches.length, 0);
  assert.equal(h.state.notices.length, 0);
  assert.ok(h.state.cleared >= 1);
  h.unmount();
});

test('a different size on the booking is offered, not overwritten', async () => {
  const h = harness(draft({ tyreLines: sized('225/45 R17'), manualPriceGbp: 95 }), [booking({ customerTyreReport: answer() })]);
  h.render(); await settle();
  assert.equal(h.state.draft.tyreLines[0].size, '225/45 R17');
  assert.equal(h.state.alerts.length, 1);
  const [title, body, buttons] = h.state.alerts[0];
  assert.equal(title, 'Customer tyre size differs');
  assert.equal(body, 'The customer says 205/55 R16. This booking has 225/45 R17.');
  assert.deepEqual(plain(buttons.map((button) => button.text)), ['Keep 225/45 R17', 'Use 205/55 R16']);
  // The message stays in the location section after the banner goes.
  assert.deepEqual(plain(h.render() && h.state.message), { kind: 'warn', text: body });
  buttons[1].onPress();
  assert.equal(h.state.draft.tyreLines[0].size, '205/55 R16');
  assert.equal(h.state.draft.tyreConfirmedFromSidewall, true);
  assert.equal(h.state.draft.manualPriceGbp, 95);
  h.unmount();
});

test('a half-typed size is shown as typed in the question', async () => {
  const h = harness(draft({ tyreLines: sized('205/5') }), [booking({ customerTyreReport: answer() })]);
  h.render(); await settle();
  const [, body, buttons] = h.state.alerts[0];
  assert.equal(body, 'The customer says 205/55 R16. This booking has 205/5.');
  assert.deepEqual(plain(buttons.map((button) => button.text)), ['Keep 205/5', 'Use 205/55 R16']);
  h.unmount();
});

test('with several sizes on the booking the admin is told, and nothing changes', async () => {
  const h = harness(draft({ tyreLines: sized('195/65 R15', '225/45 R17') }), [booking({ customerTyreReport: answer() })]);
  h.render(); await settle();
  const [, body, buttons] = h.state.alerts[0];
  assert.equal(body, 'The customer says 205/55 R16. This booking has 195/65 R15, 225/45 R17. Check which tyre it is and update the sizes.');
  assert.deepEqual(plain(buttons.map((button) => button.text)), ['OK']);
  assert.equal(h.state.patches.filter((patch) => patch.tyreLines).length, 0);
  h.unmount();

  const one = harness(draft({ tyreLines: sized('205/55 R16', '225/45 R17') }), [booking({ customerTyreReport: answer() })]);
  one.render(); await settle();
  assert.equal(one.state.alerts.length, 0);
  assert.equal(one.state.draft.tyreConfirmedFromSidewall, false);
  assert.deepEqual(plain(one.state.notices), [{ kind: 'info', text: 'The customer says 205/55 R16, one of the sizes on this booking.' }]);
  one.unmount();
});

test('the same size read off the tyre confirms it from the sidewall', async () => {
  const h = harness(draft({ tyreLines: sized('205/55 R16') }), [booking({ customerTyreReport: answer() })]);
  h.render(); await settle();
  assert.equal(h.state.draft.tyreConfirmedFromSidewall, true);
  assert.equal(h.state.draft.tyreLines[0].size, '205/55 R16');
  assert.deepEqual(plain(h.state.notices), [{ kind: 'ok', text: 'The customer confirmed 205/55 R16.' }]);
  h.unmount();
});

test('waits for a price being worked out before taking the answer', async () => {
  const h = harness(draft({ tyreLines: sized('225/45 R17') }), [booking({ customerTyreReport: answer() })]);
  h.state.priceLoading = true;
  h.render(); await settle();
  assert.equal(h.state.alerts.length, 0);
  assert.equal(h.state.patches.length, 0);
  h.state.priceLoading = false;
  h.render();
  await h.tyreInterval().callback(); await settle();
  assert.equal(h.state.alerts.length, 1);
  h.unmount();
});

test('"I can\'t find it" tells the admin once and keeps checking for a size', async () => {
  const unknown = answer({ answer: 'unknown', sizes: [], at: '2026-12-14T16:00:00.000Z' });
  const h = harness(draft(), [booking({ customerTyreReport: unknown }), booking({ customerTyreReport: unknown }), booking({ customerTyreReport: answer({ at: '2026-12-14T16:05:00.000Z' }) })]);
  h.render(); await settle();
  assert.deepEqual(plain(h.state.notices), [{ kind: 'warn', text: 'The customer could not find the tyre size. Call them to check.' }]);
  assert.equal(h.state.cleared, 0);
  h.render();
  await h.tyreInterval().callback(); await settle();
  assert.equal(h.state.notices.length, 1, 'not told twice');
  h.render();
  await h.tyreInterval().callback(); await settle();
  assert.equal(h.state.draft.tyreLines[0].size, '205/55 R16');
  assert.equal(h.state.notices.length, 2);
  h.unmount();
});

test('does not check while the location is pending, after payment or dispatch, or for an address booking', async () => {
  for (const extra of [
    { location: { ...draft().location, status: 'pending' } },
    { location: { ...draft().location, method: 'address' } },
    { paymentLink: { url: 'https://example.test/pay' } },
    { dispatchedRefNumber: 'TR-1' },
    { dispatchedBookingId: 'booking-1' },
    { bookingTimingNeedsReview: true },
    { serviceType: 'assess' },
    { quickBookingId: null },
  ]) {
    const h = harness(draft(extra), [booking({ customerTyreReport: answer() })]);
    h.render(); await settle();
    assert.equal(h.tyreInterval(), undefined);
    assert.equal(h.state.patches.filter((patch) => patch.tyreLines).length, 0);
    h.unmount();
  }
});

test('after "I can\'t find it", stops checking once the link has closed', async () => {
  const unknown = answer({ answer: 'unknown', sizes: [] });
  const h = harness(draft({ customerTyreReportKey: 'quick-1:2026-12-14T16:00:00.000Z' }),
    [booking({ customerTyreReport: unknown }, { locationLinkExpiry: '2020-01-01T00:00:00.000Z' })]);
  h.render(); await settle();
  assert.ok(h.state.cleared >= 1);
  assert.equal(h.state.notices.length, 0);
  h.unmount();
});

test('an answer that arrived while the app was closed is still taken after the link has closed', async () => {
  const h = harness(draft(), [booking({ customerTyreReport: answer() }, { locationLinkExpiry: '2020-01-01T00:00:00.000Z' })]);
  h.render(); await settle();
  assert.equal(h.state.draft.tyreLines[0].size, '205/55 R16');
  h.unmount();
});

test('stops checking once the link has closed or the booking is gone', async () => {
  const closed = harness(draft(), [booking({ total: 1 }, { locationLinkExpiry: '2020-01-01T00:00:00.000Z' })]);
  closed.render(); await settle();
  assert.ok(closed.state.cleared >= 1);
  closed.unmount();
  const gone = harness(draft(), [null]);
  gone.state.responses = [new gone.ApiError('Not found', 404)];
  gone.render(); await settle();
  assert.ok(gone.state.cleared >= 1);
  gone.unmount();
});
