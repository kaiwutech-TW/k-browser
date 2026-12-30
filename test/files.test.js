// @ts-check
// The file area is named by the client's principal: a client removed and added again under
// the same name sees none of the old one's files. Download / upload themselves: test/integration/p5c.test.js.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import * as auth from '../src/auth.js';
import * as files from '../src/files.js';
import { McpSession } from '../src/mcp/server.js';

beforeEach(() => {
  process.env.KBROWSER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-files-'));
});

/** @param {string} name */
function session(name) {
  return new McpSession({ name, port: 1, record: /** @type {any} */ (auth.clientRecord(name)), connect: /** @type {any} */ (async () => { throw new Error('no browser'); }) });
}
/** @param {any} r */
const head = (r) => JSON.parse(r.content[0].text.split('\n')[0]);

test('a client added again under the same name gets a new file area: the old files are neither listed nor usable', async () => {
  auth.addClient('agent');
  const old = /** @type {any} */ (auth.clientRecord('agent')).principal;
  files.writeNew(old, 'report.txt', [Buffer.from('OLDCLIENT_CANARY')]);
  assert.deepEqual(head(await session('agent').call('files', { action: 'list' })).files.map((/** @type {any} */ f) => f.name), ['report.txt']);
  auth.removeClient('agent');
  auth.addClient('agent');
  const now = /** @type {any} */ (auth.clientRecord('agent')).principal;
  assert.notEqual(now, old);
  assert.deepEqual(head(await session('agent').call('files', { action: 'list' })).files, []);
  assert.throws(() => files.existing(now, 'report.txt'), files.FilesError, 'what the bridge checks before an upload');
  assert.ok(!fs.existsSync(path.join(auth.home(), 'files', 'agent')), 'never a directory named after the client');
});

test('files list names the folder of the area, so the agent knows where to put a file without reading its client record', async () => {
  auth.addClient('agent');
  const { principal, token } = /** @type {any} */ (auth.clientRecord('agent'));
  const r = await session('agent').call('files', { action: 'list' });
  const h = head(r);
  assert.equal(h.dir, path.join(/** @type {string} */ (process.env.KBROWSER_HOME), 'files', principal));
  assert.ok(fs.statSync(h.dir).isDirectory() && (fs.statSync(h.dir).mode & 0o777) === 0o700);
  assert.ok(!JSON.stringify(r).includes(token));
  fs.writeFileSync(path.join(h.dir, 'clip.mp4'), 'x');
  assert.deepEqual(head(await session('agent').call('files', { action: 'list' })).files, [{ name: 'clip.mp4', size: 1 }]);
});

test('removeArea: never made or empty goes; holding anything stays unless all; a link or a stranger in its place is left alone', () => {
  const root = path.join(/** @type {string} */ (process.env.KBROWSER_HOME), 'files');
  assert.deepEqual(files.removeArea('aaaa'), { dir: path.join(root, 'aaaa'), removed: false, held: 0 });
  assert.equal(fs.existsSync(root), false, 'asking about an area makes nothing');

  const empty = files.areaOf('bbbb');
  assert.deepEqual(files.removeArea('bbbb'), { dir: empty, removed: true, held: 0 });
  assert.equal(fs.existsSync(empty), false);

  const full = files.areaOf('cccc');
  const other = files.areaOf('dddd');
  fs.writeFileSync(path.join(full, 'a.txt'), 'a');
  fs.writeFileSync(path.join(other, 'keep.txt'), 'k');
  fs.symlinkSync(path.join(other, 'keep.txt'), path.join(full, 'link')); // a link inside is unlinked, its target stays
  assert.deepEqual(files.removeArea('cccc'), { dir: full, removed: false, held: 2 });
  assert.ok(fs.existsSync(path.join(full, 'a.txt')));
  assert.deepEqual(files.removeArea('cccc', { all: true }), { dir: full, removed: true, held: 2 });
  assert.equal(fs.existsSync(full), false);
  assert.equal(fs.readFileSync(path.join(other, 'keep.txt'), 'utf8'), 'k', 'only that client\'s area went');

  // a link where the area should be: the folder it points to is never emptied
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-elsewhere-'));
  fs.writeFileSync(path.join(elsewhere, 'precious.txt'), 'p');
  fs.symlinkSync(elsewhere, path.join(root, 'eeee'));
  assert.throws(() => files.removeArea('eeee', { all: true }), files.FilesError);
  assert.ok(fs.existsSync(path.join(elsewhere, 'precious.txt')));
  assert.throws(() => files.removeArea('../clients', { all: true }), files.FilesError);
  assert.throws(() => files.removeArea('', { all: true }), files.FilesError);
});

