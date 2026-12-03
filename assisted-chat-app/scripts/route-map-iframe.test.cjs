const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// On web the route map is a sandboxed srcdoc iframe. Its HTML changes two or
// three times right after mount (address text, then the route); reloading the
// same iframe while its first load was still running left the map blank.
test('the web route map waits for settled HTML and remounts instead of reloading', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'LocationSection.tsx'), 'utf8');
  assert.match(source, /const WEB_ROUTE_MAP_SETTLE_MS = \d+;/);
  assert.match(source, /setTimeout\(\(\) => \{\s*setWebRouteMapFrame\(/);
  const iframe = source.slice(source.indexOf("createElement('iframe'"), source.indexOf("createElement('iframe'") + 400);
  assert.match(iframe, /key: `route-map-\$\{webRouteMapFrame\.version\}`/);
  assert.match(iframe, /srcDoc: webRouteMapFrame\.html/);
  assert.match(iframe, /sandbox: 'allow-scripts'/);
  assert.doesNotMatch(iframe, /allow-same-origin/);
});
