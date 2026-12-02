'use strict';
// Copies exactly the frozen release files out of the repository's app folder
// into a clean staging folder, so repository-only content (the Android
// project, old local build logs) never reaches the iOS build. Every copied
// file must match the frozen manifest byte for byte; verify-source.cjs then
// re-checks the staged folder as the whole app.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function check(condition, label) { if (!condition) throw Error(label); }
const root = process.env.CM_BUILD_DIR || process.cwd();
const sourceDir = path.resolve(root, process.env.ASSISTED_SOURCE_APP_DIR || 'assisted-chat-app');
const stagedDir = path.resolve(root, process.env.ASSISTED_APP_DIR || '');
check(process.env.ASSISTED_APP_DIR && stagedDir.startsWith(path.resolve(root) + path.sep), 'Staging folder must be inside the build checkout');
check(stagedDir !== sourceDir, 'Staging folder must differ from the repository app folder');
check(!fs.existsSync(stagedDir), 'Staging folder already exists');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'source-manifest.json'), 'utf8'));
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
check(Array.isArray(manifest.files) && manifest.files.length === manifest.fileCount, 'Invalid frozen source manifest');
check(hash(JSON.stringify(manifest.files)) === manifest.sourceManifestSha256, 'Frozen source manifest hash mismatch');

for (const entry of manifest.files) {
  check(typeof entry.path === 'string' && !/[\\:\x00]/.test(entry.path) && !entry.path.split('/').includes('..') && !path.isAbsolute(entry.path), 'Unsafe manifest path');
  const from = path.join(sourceDir, entry.path);
  const stat = fs.lstatSync(from);
  check(stat.isFile() && !stat.isSymbolicLink(), 'Missing or non-regular release file: ' + entry.path);
  const bytes = fs.readFileSync(from);
  check(bytes.length === entry.bytes && hash(bytes) === entry.sha256, 'Release file differs from frozen manifest: ' + entry.path);
  const to = path.join(stagedDir, entry.path);
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.writeFileSync(to, bytes, { mode: 0o600 });
}
console.log(JSON.stringify({ staged: true, files: manifest.fileCount, stagedDir: path.relative(root, stagedDir) }));
