const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Attachment URLs are supplied by customers and drivers, so saving one must
// never send the admin bearer token to a host outside the API origin.
function loadChatDownload({ token, baseUrl }) {
  const filename = path.join(__dirname, '..', 'src', 'lib', 'chat-download.ts');
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const dependencies = {
    'react-native': { Linking: {}, Platform: { OS: 'ios' } },
    './api': { getAdminToken: () => token, getApiBaseUrl: () => baseUrl },
    './chat-attachments': { resolveChatAudioUri: (uri) => uri },
  };
  const module = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${compiled}\n})`, { URL, Date }, { filename })((name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  }, module, module.exports);
  return module.exports;
}

const API = 'https://www.tyrerescue.uk';

test('the admin token is sent to attachment URLs on the API origin', () => {
  const { chatAttachmentAuthHeaders } = loadChatDownload({ token: 'acs_v1.test', baseUrl: API });
  assert.deepEqual(
    { ...chatAttachmentAuthHeaders(`${API}/api/chat/uploads/abc.jpg`) },
    { Authorization: 'Bearer acs_v1.test' },
  );
});

test('the admin token is never sent to a third-party attachment host', () => {
  const { chatAttachmentAuthHeaders } = loadChatDownload({ token: 'acs_v1.test', baseUrl: API });
  for (const url of [
    'https://attacker.example/x.jpg',
    'https://www.tyrerescue.uk.attacker.example/x.jpg',
    'http://www.tyrerescue.uk/api/chat/uploads/abc.jpg',
    'https://blob.vercel-storage.com/chat/abc.jpg',
    'not a url',
  ]) {
    assert.deepEqual({ ...chatAttachmentAuthHeaders(url) }, {}, url);
  }
});

test('no token means no auth header', () => {
  const { chatAttachmentAuthHeaders } = loadChatDownload({ token: null, baseUrl: API });
  assert.deepEqual({ ...chatAttachmentAuthHeaders(`${API}/api/chat/uploads/abc.jpg`) }, {});
});
