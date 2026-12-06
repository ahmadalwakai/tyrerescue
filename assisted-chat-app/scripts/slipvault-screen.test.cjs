const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

const source = (file) => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');

test('SlipVault is administered from Setup in More, in the Tyre Rescue workspace only', () => {
  const screen = source('components/AssistedChatScreen.tsx');
  assert.match(screen, /if \(!activeProjectId \|\| activeProjectId === 'tyrerescue'\) \{(?:(?!\n    \})[\s\S])*id: 'slipvault-app'/);
  assert.match(screen, /<SlipVaultModal visible=\{slipVaultOpen\}/);
  // Background popups must not appear over the screen.
  assert.match(screen, /const operatorModalActive = [\s\S]{0,400}slipVaultOpen/);
  assert.match(source('components/MoreSheet.tsx'), /key: 'setup',[\s\S]{0,300}'slipvault-app'/);
});

test('the release record counts its steps and only links to secure pages', () => {
  const { slipVaultProgress, SLIPVAULT_RELEASE_STEPS, SLIPVAULT_LINKS, SLIPVAULT } = loadSource('lib/slipvault-app.ts', {});
  assert.equal(slipVaultProgress([{ label: 'a', done: true }, { label: 'b', done: false }]), '1 of 2 release steps done');
  assert.equal(slipVaultProgress(), `4 of ${SLIPVAULT_RELEASE_STEPS.length} release steps done`);
  assert.ok(SLIPVAULT_LINKS.every((link) => link.url.startsWith('https://')));
  assert.equal(SLIPVAULT.bundleId, 'uk.tyrerescue.slipvault');
});
