const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

const types = loadSource('types/price-confirmations.ts', {});
const id = '40000000-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-12-15T20:00:00Z');
const item = (extra = {}) => ({
  quickBookingId: id, customerName: 'Sam', customerPhone: '07700900123', serviceType: 'fit', totalPence: 22786,
  proposedAt: '2026-12-15T19:58:00.000Z', overdue: false, pageOpen: false, etaMinutes: 14, distanceMiles: 5, bookingType: 'emergency',
  scheduledAt: null, tyres: [{ size: '235/65 R16C', brand: 'Budget', pattern: 'P', quantity: 2 }], discount: null, ...extra,
});

test('a price alert opens its pop-up; other alerts do not', () => {
  assert.equal(types.priceConfirmationIdFrom({ type: 'price_needs_confirm', quickBookingId: id }), id);
  assert.equal(types.priceConfirmationIdFrom({ type: 'price_confirm_reminder', quickBookingId: id }), id);
  assert.equal(types.priceConfirmationIdFrom({ type: 'location_shared', quickBookingId: id }), null);
  assert.equal(types.priceConfirmationIdFrom({ type: 'price_needs_confirm', quickBookingId: 'x' }), null);
  assert.equal(types.priceConfirmationIdFrom(null), null);
});

test('reads only whole prices from the server', () => {
  const items = types.readPriceConfirmations({ items: [
    item(),
    { ...item(), totalPence: 0 },
    { ...item(), totalPence: '22786' },
    { quickBookingId: id },
    { ...item({ customerName: '  ', customerPhone: '', bookingType: 'other', tyres: [{ size: 1 }], overdue: 'yes', pageOpen: 'yes' }) },
  ] });
  assert.equal(items.length, 2);
  // Objects made inside the loader's context: compared as plain data.
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(items[0]), item());
  assert.equal(items[1].customerName, 'Customer');
  assert.equal(items[1].customerPhone, null);
  assert.equal(items[1].bookingType, 'emergency');
  assert.equal(items[1].overdue, false);
  assert.equal(items[1].pageOpen, false);
  assert.equal(items[1].tyres.length, 0);
  assert.equal(types.readPriceConfirmations({ error: 'x' }).length, 0);
});

test('reads the total as staff type it, in pence', () => {
  assert.equal(types.parsePoundsInput('94.80'), 9480);
  assert.equal(types.parsePoundsInput('£94.8'), 9480);
  assert.equal(types.parsePoundsInput(' 95 '), 9500);
  assert.equal(types.parsePoundsInput('1,250.5'), 125050);
  assert.equal(types.parsePoundsInput('94.805'), null);
  assert.equal(types.parsePoundsInput('-5'), null);
  assert.equal(types.parsePoundsInput('abc'), null);
  assert.equal(types.parsePoundsInput(''), null);
  assert.equal(types.poundsInputFor(22786), '227.86');
});

test('quick buttons move the total by whole pounds, within what the server takes', () => {
  assert.equal(types.nudgedTotal(22786, -10), 21786);
  assert.equal(types.nudgedTotal(22786, 5), 23286);
  assert.equal(types.nudgedTotal(300, -5), 100);
  assert.equal(types.nudgedTotal(499800, 10), 500000);
  assert.equal(types.totalProblem(null), 'Type the total in pounds, for example 94.80.');
  assert.equal(types.totalProblem(99), 'The total must be at least £1.00.');
  assert.equal(types.totalProblem(500001), 'The total cannot be over £5,000.');
  assert.equal(types.totalProblem(100), null);
});

test('describes the job, where and when, and how long the customer has waited', () => {
  assert.equal(types.priceConfirmationJob(item()), '2 x 235/65 R16C Budget');
  assert.equal(types.priceConfirmationJob(item({ tyres: [], serviceType: 'repair' })), 'Puncture repair');
  assert.equal(types.priceConfirmationWhere(item()), '5.0 mi away · fitter about 14 min');
  assert.equal(types.priceConfirmationWhere(item({ distanceMiles: null, etaMinutes: null })), 'emergency');
  assert.equal(types.priceConfirmationWhere(item({ bookingType: 'scheduled', scheduledAt: '2026-12-16T09:00:00.000Z' })),
    '5.0 mi away · booked for Wed 16 Dec, 09:00');
  assert.equal(types.waitedFor(item(), NOW), '2 min');
  assert.equal(types.waitedFor(item({ proposedAt: '2026-12-15T19:59:30.000Z' }), NOW), 'just now');
  assert.equal(types.formatPence(9480), '£94.80');
});

test('says where Done sends the price', () => {
  assert.equal(types.priceConfirmationDelivery({ pageOpen: true }), 'On their page now: Done shows them the price.');
  assert.equal(types.priceConfirmationDelivery({ pageOpen: false }), 'Not on their page: Done texts them the price and link.');
});

test('opens the oldest price not put away with "Later"', () => {
  const second = item({ quickBookingId: '40000000-0000-4000-8000-000000000002' });
  const later = new Map([[id, NOW + 60_000]]);
  assert.equal(types.nextPriceConfirmation([item(), second], later, NOW), second);
  assert.equal(types.nextPriceConfirmation([item(), second], later, NOW + 60_000).quickBookingId, id);
  assert.equal(types.nextPriceConfirmation([], later, NOW), null);
  assert.equal(types.PRICE_CONFIRM_LATER_MS, 120000);
});

test('a refusal from an out-of-date list refreshes it', () => {
  for (const code of ['NOT_WAITING', 'PRICE_CHANGED', 'BOOKED', 'CLOSED', 'NOT_FOUND']) assert.equal(types.confirmRefusalIsStale(code), true);
  for (const code of ['TOTAL_REFUSED', 'PRICE_FAILED', 'BUSY', undefined]) assert.equal(types.confirmRefusalIsStale(code), false);
});

test('the sound is bundled for alerts, and the pop-up is wired into the chat screen', () => {
  const root = path.join(__dirname, '..');
  const appJson = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  const plugin = appJson.expo.plugins.find((entry) => Array.isArray(entry) && entry[0] === 'expo-notifications');
  assert.ok(plugin[1].sounds.includes('./assets/sounds/price_confirm.wav'));
  assert.ok(fs.statSync(path.join(root, 'assets/sounds/price_confirm.wav')).size > 1000);
  assert.equal(types.PRICE_CONFIRM_SOUND, 'price_confirm.wav');

  const notifications = fs.readFileSync(path.join(root, 'src/lib/notifications.ts'), 'utf8');
  assert.match(notifications, /'price_confirm\.wav'/);
  assert.match(notifications, /export async function playPriceConfirmSound/);
  assert.match(fs.readFileSync(path.join(root, 'src/lib/notifications.web.ts'), 'utf8'), /export async function playPriceConfirmSound/);

  const screen = fs.readFileSync(path.join(root, 'src/components/AssistedChatScreen.tsx'), 'utf8');
  assert.match(screen, /const priceConfirmationId = priceConfirmationIdFrom\(data\);/);
  assert.match(screen, /<PriceConfirmModal prices=\{\{ \.\.\.priceConfirmations, visible: priceConfirmations\.visible && !urgentPopupOpen && !operatorModalActive \}\} \/>/);
  assert.match(screen, /visible: driverJourneys\.visible && !urgentPopupOpen && !operatorModalActive && !priceConfirmations\.visible/);

  const hook = fs.readFileSync(path.join(root, 'src/hooks/usePriceConfirmations.ts'), 'utf8');
  assert.match(hook, /api\.get<unknown>\('\/api\/mobile\/admin\/price-confirmations'\)/);
  assert.match(hook, /\{ totalPence, proposedAt: item\.proposedAt \}/);
  // "Don't send, we'll call".
  assert.match(hook, /`\/api\/mobile\/admin\/price-confirmations\/\$\{item\.quickBookingId\}\/decline`, \{ proposedAt: item\.proposedAt \}/);
  assert.match(fs.readFileSync(path.join(root, 'src/components/alerts/PriceConfirmModal.tsx'), 'utf8'), /onPress=\{\(\) => \{ void prices\.decline\(\); \}\}/);
  // The sound the pop-up played is not played again by the alert for that price.
  assert.match(hook, /playPriceConfirmSound\(next\.quickBookingId, next\.proposedAt\)/);
  // A new price for the same quote (a discount request) is not silenced by the last one's sound.
  assert.match(notifications, /pricePopupSounds\.get\(priceSoundKey\(id, proposedAt\)\)/);
  assert.match(notifications, /if \(priceSoundAlreadyPlayed\(notification\.request\.content\.data\)\) \{/);
});

test('reads a discount request and its three prices, dropping any that are not a discount', () => {
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const discount = {
    budgetPence: 9000, fromPence: 22786,
    options: [
      { level: 'low', totalPence: 18300 },
      { level: 'medium', totalPence: 20000 },
      { level: 'high', totalPence: 21600 },
      { level: 'high', totalPence: 22786 },
      { level: 'huge', totalPence: 1000 },
      { level: 'low', totalPence: 18300.5 },
    ],
  };
  const [read] = types.readPriceConfirmations({ items: [item({ discount })] });
  assert.deepEqual(plain(read.discount), {
    budgetPence: 9000, fromPence: 22786,
    options: [
      { level: 'low', totalPence: 18300 },
      { level: 'medium', totalPence: 20000 },
      { level: 'high', totalPence: 21600 },
    ],
  });
  // A request the app cannot read is shown as a plain price to confirm.
  assert.equal(types.readPriceConfirmations({ items: [item({ discount: { budgetPence: 'x', fromPence: 22786 } })] })[0].discount, null);
  assert.equal(types.readPriceConfirmations({ items: [item({ discount: undefined })] })[0].discount, null);
});

test('colours a discount by how much it leaves: green high, amber medium, red low', () => {
  assert.deepEqual({ ...types.discountLevelLook('high') }, { label: 'High', tone: 'success' });
  assert.deepEqual({ ...types.discountLevelLook('medium') }, { label: 'Medium', tone: 'warning' });
  assert.deepEqual({ ...types.discountLevelLook('low') }, { label: 'Low', tone: 'danger' });
  assert.equal(types.discountOff(12840, 11200), '£16.40 off (13%)');
});

test('the pop-up shows the budget, the three prices and "keep the same price"', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'alerts', 'PriceConfirmModal.tsx'), 'utf8');
  assert.match(source, /The customer requested a discount\. Their budget:/);
  assert.match(source, /Keep the same price/);
  assert.match(source, /item\.discount\.options\.map/);
  assert.match(source, /No discount now, we\\'ll call them/);
  assert.match(source, /A discount can't be more than their price now/);
});
