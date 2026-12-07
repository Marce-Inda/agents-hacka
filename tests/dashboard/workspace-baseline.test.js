'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { captureWorkspace, compareWorkspaces } = require('../../scripts/dashboard/workspace-baseline.cjs');

test('reports created, edited and removed files without relying on Git', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-workspace-baseline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'dependency.js'), 'original');
  fs.writeFileSync(path.join(root, 'greet.cjs'), 'Hello');
  fs.writeFileSync(path.join(root, 'remove.cjs'), 'obsolete');
  const before = captureWorkspace(root);
  fs.writeFileSync(path.join(root, 'greet.cjs'), 'Hola!');
  fs.writeFileSync(path.join(root, 'greet.test.cjs'), 'test');
  fs.unlinkSync(path.join(root, 'remove.cjs'));
  fs.writeFileSync(path.join(root, 'node_modules', 'dependency.js'), 'changed');
  const result = compareWorkspaces(before, captureWorkspace(root));
  assert.deepEqual(result, { complete: true, total: 3, files: [
    { path: 'greet.cjs', kind: 'modified' },
    { path: 'greet.test.cjs', kind: 'added' },
    { path: 'remove.cjs', kind: 'deleted' },
  ] });
  assert.equal(captureWorkspace(root, { maxEntries: 1 }).complete, false);
  const partial = captureWorkspace(root, { maxBytes: 1 });
  assert.equal(partial.complete, false);
  assert.deepEqual(compareWorkspaces(before, partial), { complete: false, total: 0, files: [] });

  fs.writeFileSync(path.join(root, '.env.local'), 'private');
  assert.equal(captureWorkspace(root).files.has('.env.local'), false);
});
