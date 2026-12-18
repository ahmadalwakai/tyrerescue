const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

const source = (file) => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').replace(/\r\n/g, '\n');
const money = loadSource('lib/money.ts', {});
const fields = loadSource('lib/optional-customer-fields.ts', { './money': money });
const routes = loadSource('lib/routes.ts', { '@/lib/api': { api: {} }, '@/lib/optional-customer-fields': fields });
const reactNative = { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, Platform: { OS: 'ios' } };
const takingsHook = loadSource('hooks/useTodayPayments.ts', { react: {}, 'react-native': reactNative, '@/lib/api': { api: {}, getApiContextRevision: () => 1 } });
const takings = loadSource('components/HeaderTodayTakings.tsx', {
  react: {}, 'react-native': { Animated: {}, Easing: {}, StyleSheet: { create: (styles) => styles }, Text: 'Text' },
  'react/jsx-runtime': { jsx: () => null, jsxs: () => null }, '@/lib/money': money,
  './motion': { USE_NATIVE_DRIVER: true, useReducedMotion: () => false }, './theme': { colors: { danger: '#f00' } },
  './fonts': { DIN_NUMBERS: 'DINAlternate-Bold' },
});
const callersTypes = loadSource('types/daily-callers.ts', {});
const callersText = loadSource('lib/daily-callers-presentation.ts', {});

test('a booking with no real name never shows "Walk-in customer"', () => {
  assert.equal(fields.customerDisplayName('Walk-in customer', '+447700900123'), '+447700900123');
  assert.equal(fields.customerDisplayName('Walk-in customer', '0000000000'), 'No name given');
  assert.equal(fields.customerDisplayName('  ', null), 'No name given');
  assert.equal(fields.customerDisplayName('07700 900123', '07700 900123'), '07700 900123');
  assert.equal(fields.customerDisplayName('Sam Smith', '07700900123'), 'Sam Smith');
  assert.equal(fields.customerDisplayName('A1 Taxis', '07700900123'), 'A1 Taxis');
});

test('messages greet "there" when the booking has no real name', () => {
  assert.equal(fields.customerGreetingName('Walk-in customer'), 'there');
  assert.equal(fields.customerGreetingName('walk-in'), 'there');
  assert.equal(fields.customerGreetingName('Sam Smith'), 'Sam');
  assert.match(routes.lateMessage({ sourceLabel: 'Tyre Rescue', refNumber: 'TYR-1', customerName: 'Walk-in customer' }, Date.UTC(2026, 11, 16, 12)), /^Hi there, this is Tyre Rescue/);
  assert.match(source('lib/whatsapp-templates.ts'), /return customerGreetingName\(draft\.customer\.name\);/);
  assert.equal(fields.isPlaceholderCustomerPhone('+44 0000000000'), true);
  assert.equal(fields.isPlaceholderCustomerPhone('07700900123'), false);
});

test('every list that showed the name uses the display rule', () => {
  for (const file of ['components/AdminBookingsModal.tsx', 'components/RoutesModal.tsx', 'components/TrackingModal.tsx',
    'components/alerts/PriceConfirmModal.tsx', 'components/chat/ChatBookingContext.tsx']) {
    const text = source(file);
    assert.match(text, /customerDisplayName\(/, file);
    assert.doesNotMatch(text, /\{(item|booking|job|data\.booking)\.customerName\}/, file);
  }
  assert.match(source('components/AdminBookingsModal.tsx'), /setEditName\(isPlaceholderCustomerName\(b\.customerName\) \? '' : b\.customerName\)/);
});

test('the red figure is money in today, in pounds, counting up', () => {
  // Payments that arrived; a refund for an earlier job is not taken off.
  assert.equal(takingsHook.todayPaymentsPence({ collectedPence: 43294, netPence: 31294 }), 43294);
  assert.equal(takingsHook.todayPaymentsPence({ collectedPence: -5 }), null);
  assert.equal(takingsHook.todayPaymentsPence({ collectedPence: 'x' }), null);
  assert.equal(takingsHook.todayPaymentsPath(null), '/api/mobile/admin/payments/today');
  assert.equal(takingsHook.todayPaymentsPath('kerbside_tyres'), '/api/mobile/admin/payments/today?sourceApp=kerbside_tyres');
  assert.equal(takings.formatTakings(43294), '£432.94');
  assert.equal(takings.formatTakings(0), '£0.00');
  assert.equal(takings.countUpValue(0, 1000, 0), 0);
  assert.equal(takings.countUpValue(0, 1000, 1), 1000);
  assert.equal(takings.countUpValue(0, 1000, 2), 1000);
  assert.ok(takings.countUpValue(0, 1000, 0.5) > 500, 'eases out');
  const header = source('components/HeaderTodayTakings.tsx');
  assert.match(header, /color: colors\.danger/);
  const screen = source('components/AssistedChatScreen.tsx');
  assert.match(screen, /useTodayPayments\(api\.hasAdminToken, workspaceSourceApp\)/);
  // Under the phone wheel (owner, 17 Dec 2026), large, with "Taken today" under it.
  assert.match(screen, /<HeaderTodayTakings pence=\{todayTakingsPence\} size="hero" \/>\n\s*<Text style=\{styles\.headerStatsLabel\}>Taken today<\/Text>/);
  assert.match(header, /amountHero: \{ fontFamily: DIN_NUMBERS, fontSize: 40/);
});

test('bookings open on Today, made or visited today, and roll over at midnight', () => {
  const modal = source('components/AdminBookingsModal.tsx');
  assert.match(modal, /useState<BookingsView>\('today'\)/);
  assert.match(modal, /params\.set\('day', day\);/);
  assert.match(modal, /setView\('today'\);\n      loadToday\(nextSource\);/);
  assert.match(modal, /loadedDay !== londonToday\(\)\) loadToday\(todaySource\)/);
  assert.match(modal, /const todaySource = initialSourceApp \?\? 'all';/);
  assert.doesNotMatch(modal, /loadToday\(appliedSource\)/);
  assert.match(modal, /\{view === 'all' \? \(\n        <View style=\{styles\.filterBox\}>/);
});

test('the send sheet asks for the number first; WhatsApp and SMS appear once it is in', () => {
  const sheet = source('components/LocationSection.tsx');
  const field = sheet.indexOf('testID="location-send-phone"');
  const list = sheet.indexOf('<View style={styles.sendOptionList}>');
  assert.ok(field > 0 && field < list, 'phone field above the options');
  assert.match(sheet, /options\.filter\(\(option\) => hasPhone \|\| \(option\.method !== 'whatsapp' && option\.method !== 'sms'\)\)/);
  assert.match(source('components/AssistedChatScreen.tsx'), /onCustomerPhoneChange=\{handlePhoneChange\}/);
});

test('today\'s calls keeps good rows in order and drops broken ones', () => {
  const day = callersTypes.normalizeDailyCallers({
    date: '2026-12-16', today: '2026-12-16', bonlineEnabled: true,
    callers: [
      { order: 1, phone: '+447700900111', firstAt: '2026-12-16T09:14:00Z', lastAt: '2026-12-16T09:20:00Z', calls: 2, answered: 1, missed: 1, source: 'bonline', name: null, stage: 'paid', quickBookingId: 'q1', bookingRef: 'TYR-2026-AAAA1111' },
      { order: 2, phone: '07700 900222', firstAt: '2026-12-16T10:00:00Z', source: 'other_line', stage: 'link_sent' },
      { order: 3, phone: '', firstAt: '2026-12-16T11:00:00Z' },
      { order: 4, phone: '07700 900333', firstAt: 'not a time' },
      { order: 5, phone: '07700 900444', firstAt: '2026-12-16T12:00:00Z', stage: 'something new' },
    ],
    summary: { callers: 3, booked: 1, paid: 1, callBack: 0 },
  });
  assert.deepEqual(Array.from(day.callers, (c) => [c.order, c.source, c.stage]), [[1, 'bonline', 'paid'], [2, 'other_line', 'link_sent'], [5, 'bonline', 'unknown']]);
  assert.equal(callersTypes.normalizeDailyCallers({ date: 'yesterday' }), null);
  assert.equal(callersTypes.normalizeDailyCallers(null), null);
});

test('today\'s calls reads like the owner asked: 1st, 2nd, with what happened', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23].map(callersText.ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd']);
  assert.equal(callersText.callerTime('2026-12-16T09:14:00Z'), '09:14');
  assert.equal(callersText.callerTime('2026-07-16T09:14:00Z'), '10:14', 'British Summer Time');
  assert.equal(callersText.callerLine({ source: 'other_line', calls: 0, answered: 0, missed: 0 }), 'Other line · link sent');
  assert.equal(callersText.callerLine({ source: 'bonline', calls: 2, answered: 0, missed: 2 }), 'bOnline · 2 calls, none answered');
  assert.equal(callersText.DAILY_CALLER_STAGE.missed.tone, 'danger');
  assert.equal(callersText.dayHeading('2026-12-16'), 'Wed 16 Dec');
  const screen = source('components/AssistedChatScreen.tsx');
  // Owner's wheel (17 Dec 2026): Today's calls is a chip under the wheel, the red figure under that; never in the menu.
  const hero = source('components/PhoneLineHero.tsx');
  assert.match(hero, /testID="assisted-chat-header-todays-calls"/);
  const wheel = screen.indexOf('<PhoneLineHero');
  const figure = screen.indexOf('<HeaderTodayTakings pence={todayTakingsPence} size="hero" />', wheel);
  assert.ok(wheel > 0 && figure > wheel, 'the wheel, then the red figure');
  assert.match(screen, /onOpenTodaysCalls=\{onOpenTodaysCalls\}/);
  assert.match(screen, /onOpenTodaysCalls=\{api\.hasAdminToken \? \(\) => setDailyCallersOpen\(true\) : undefined\}/);
  assert.doesNotMatch(screen, /id: 'daily-callers'/);
  assert.doesNotMatch(source('components/MoreSheet.tsx'), /daily-callers/);
  assert.match(screen, /dailyCallersOpen \|\| dailyCallersDismissing/);
});

test('tapping a caller looks up that number\'s bookings, newest first', () => {
  assert.equal(callersText.callerBookingsPath('+44 7700 900123'), '/api/mobile/admin/bookings?search=%2B447700900123&perPage=5');
  assert.equal(callersText.callerBookingsPath('07700 900123'), '/api/mobile/admin/bookings?search=07700900123&perPage=5');
  assert.equal(callersText.newestBookingRef({ items: [{ refNumber: 'TYR-2' }, { refNumber: 'TYR-1' }] }), 'TYR-2');
  assert.equal(callersText.newestBookingRef({ items: [{ refNumber: '' }, { refNumber: ' TYR-1 ' }] }), 'TYR-1');
  assert.equal(callersText.newestBookingRef({ items: [] }), null);
  // A broken answer is an error, never "no booking" (which would start a new one).
  assert.throws(() => callersText.newestBookingRef({ bookings: [] }));
  assert.throws(() => callersText.newestBookingRef(null));
});

test('every caller card opens its booking, or starts one with the number', () => {
  const modal = source('components/DailyCallersModal.tsx');
  assert.match(modal, /<Pressable onPress=\{\(\) => onOpen\(caller\)\} disabled=\{busy\} testID="daily-caller-row"/);
  assert.match(modal, /<AppButton label="Booking"[^>]*\n\s*onPress=\{\(\) => onOpen\(caller\)\}/);
  assert.doesNotMatch(modal, /caller\.bookingRef \? \(/, 'the Booking button shows on every card');
  // Today's link booking first, then the newest booking for the number, then a new one.
  assert.match(modal, /if \(caller\.bookingRef\) \{ onOpenBooking\(caller\.bookingRef\); return; \}/);
  assert.match(modal, /if \(refNumber\) onOpenBooking\(refNumber\);\n\s*else onStartBooking\(caller\.phone\);/);
  const screen = source('components/AssistedChatScreen.tsx');
  assert.match(screen, /onStartBooking=\{\(phone\) => \{/);
  assert.match(screen, /if \(next\?\.kind === 'new'\) void handleStartBookingForCaller\(next\.phone\);/);
  // Another customer's booking on screen is never replaced without asking.
  assert.match(screen, /if \(hasDraftContent\(current\) && !\(await confirmClearDraft\(\)\)\) return;\n\s*replace\(\{ \.\.\.EMPTY_DRAFT, customer: \{ phone, name: '', email: '' \} \}\);/);
});
