const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Signing out must remove customer data cached for the operator screens, the
// unsent chat queue and the native watcher's token, but keep per-user settings.
function loadWipe({ storage, platform = 'ios', files, watcher }) {
  const filename = path.join(__dirname, '..', 'src', 'lib', 'local-data-wipe.ts');
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const dependencies = {
    '@react-native-async-storage/async-storage': {
      default: {
        getAllKeys: async () => [...storage.keys()],
        multiRemove: async (keys) => { for (const key of keys) storage.delete(key); },
      },
    },
    'react-native': { Platform: { OS: platform } },
    'expo-file-system/legacy': {
      documentDirectory: 'file:///docs/',
      deleteAsync: async (uri) => { files.deleted.push(uri); },
    },
    './urgent-watcher': watcher,
  };
  const module = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${compiled}\n})`, { Promise }, { filename })((name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  }, module, module.exports);
  return module.exports;
}

function fixtureStorage() {
  return new Map([
    ['assistedChat.adminToken.v1.backend.abc.loggedOut', '1'],
    ['assistedChat.draft.v6.workspace.https%3A%2F%2Fwww.tyrerescue.uk', '{"customer":{"phone":"07700900000"}}'],
    ['assistedChat.recentCustomers.v3', '[{"phone":"07700900000"}]'],
    ['assistedChat.todayBookings.v1', '[]'],
    ['assistedChat.outbox.v1', '{}'],
    ['assistedChat.durableOutbox.v2.base.user.device.', '{}'],
    ['assistedChat.lastSeenCustomerBooking.v1', 'TR-1'],
    ['assistedChat.pendingOpenBookings.v1', '[]'],
    ['assistedChat.dismissedUrgentBookingId.v1', 'x'],
    ['assistedChat.workspaceSelection.v1.base.user', 'tyrerescue'],
    ['assistedChat.accountPreferences.v1.origin.user', '{}'],
    ['assistedChat.appLock.v1.base.user', 'true'],
    ['assistedChat.startupDiagnostic.v1', '{}'],
    ['unrelated.key', '1'],
  ]);
}

test('sign-out wipes cached customer data, chat queue files and the watcher token', async () => {
  const storage = fixtureStorage();
  const files = { deleted: [] };
  const calls = [];
  const watcher = {
    clearUrgentWatcherAuth: async () => { calls.push('clear'); },
    stopUrgentWatcher: async () => { calls.push('stop'); },
  };
  await loadWipe({ storage, files, watcher }).wipeSignedOutLocalData();

  assert.deepEqual([...storage.keys()].sort(), [
    'assistedChat.accountPreferences.v1.origin.user',
    'assistedChat.adminToken.v1.backend.abc.loggedOut',
    'assistedChat.appLock.v1.base.user',
    'assistedChat.startupDiagnostic.v1',
    'assistedChat.workspaceSelection.v1.base.user',
    'unrelated.key',
  ]);
  assert.deepEqual(files.deleted, ['file:///docs/chat-outbox/']);
  assert.deepEqual(calls, ['clear', 'stop']);
});

test('one failing part does not stop the others', async () => {
  const storage = fixtureStorage();
  const files = { deleted: [] };
  const watcher = {
    clearUrgentWatcherAuth: async () => { throw new Error('native module missing'); },
    stopUrgentWatcher: async () => {},
  };
  await loadWipe({ storage, files, watcher }).wipeSignedOutLocalData();
  assert.equal(storage.has('assistedChat.recentCustomers.v3'), false);
  assert.deepEqual(files.deleted, ['file:///docs/chat-outbox/']);
});

test('web has no chat-outbox directory to delete', async () => {
  const storage = fixtureStorage();
  const files = { deleted: [] };
  const watcher = { clearUrgentWatcherAuth: async () => {}, stopUrgentWatcher: async () => {} };
  await loadWipe({ storage, platform: 'web', files, watcher }).wipeSignedOutLocalData();
  assert.deepEqual(files.deleted, []);
  assert.equal(storage.has('assistedChat.draft.v6.workspace.https%3A%2F%2Fwww.tyrerescue.uk'), false);
});
