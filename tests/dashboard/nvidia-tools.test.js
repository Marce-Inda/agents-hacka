'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createNvidiaTools } = require('../../scripts/dashboard/nvidia-tools.cjs');
const { nvidiaTestSandboxAvailable, runIsolatedNodeTests } = require('../../scripts/dashboard/nvidia-node-tests.cjs');

async function setup(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'ecc-nvidia-tools-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const target = path.join(folder, 'project');
  await fs.mkdir(target);
  return { folder, project: { target } };
}

test('planning exposes and permits only project listing and reading', async t => {
  const { project } = await setup(t);
  await fs.writeFile(path.join(project.target, 'notes.md'), 'existing notes');
  const tools = createNvidiaTools({ project, writable: false });
  assert.deepEqual(tools.definitions.map(tool => tool.function.name), ['list_files', 'read_file']);
  assert.deepEqual((await tools.run('list_files', {})).entries, [{ path: 'notes.md', type: 'file' }]);
  assert.equal((await tools.run('read_file', { path: 'notes.md' })).content, 'existing notes');
  assert.equal((await tools.run('write_file', { path: 'notes.md', content: 'changed' })).ok, false);
  assert.equal((await tools.run('run_node_tests', { paths: ['sum.test.cjs'] })).ok, false);
  assert.equal(tools.toolActivity(), false);
  assert.equal(tools.verificationSucceeded(), false);
});

test('file inspection rejects sensitive paths, links, directories and binary files', async t => {
  const { folder, project } = await setup(t);
  const outside = path.join(folder, 'private.txt');
  await fs.writeFile(outside, 'private');
  await fs.writeFile(path.join(project.target, '.env'), 'private');
  await fs.writeFile(path.join(project.target, 'server.pem'), 'private');
  await fs.writeFile(path.join(project.target, 'blob.txt'), Buffer.from([0, 255]));
  await fs.link(outside, path.join(project.target, 'hard.txt'));
  await fs.symlink(outside, path.join(project.target, 'sym.txt'));
  await fs.symlink(folder, path.join(project.target, 'parent'));
  const tools = createNvidiaTools({ project, writable: true, testNode() { throw new Error('No tests requested'); } });
  for (const file of ['../private.txt', outside, '.env', 'server.pem', 'hard.txt', 'sym.txt', 'parent/private.txt', 'blob.txt']) {
    assert.equal((await tools.run('read_file', { path: file })).ok, false, file);
  }
  assert.equal((await tools.run('write_file', { path: 'parent/private.txt', content: 'changed' })).ok, false);
  assert.equal((await tools.run('write_file', { path: 'sym.txt', content: 'changed' })).ok, false);
  assert.deepEqual((await tools.run('list_files', {})).entries, [{ path: 'blob.txt', type: 'file' }]);
  assert.equal(await fs.readFile(outside, 'utf8'), 'private');
});

test('approved writes are version-checked and invalidate preceding test evidence', async t => {
  const { project } = await setup(t);
  const receipts = [];
  const tools = createNvidiaTools({ project, writable: true, onEvent: event => receipts.push(event),
    async testNode({ directory, paths, signal }) {
      assert.deepEqual(paths, ['src/sum.test.cjs']);
      assert.equal(signal, undefined);
      assert.equal(await fs.readFile(path.join(directory, paths[0]), 'utf8'), 'test input');
      await assert.rejects(fs.stat(path.join(directory, '.env')), { code: 'ENOENT' });
      return { exitCode: 0, output: 'TAP version 13\n# tests 2\n# pass 2\n# fail 0' };
    },
  });
  await fs.writeFile(path.join(project.target, '.env'), 'NVIDIA_API_KEY=private');
  assert.equal((await tools.run('write_file', { path: 'src/sum.test.cjs', content: 'test input' })).ok, true);
  const first = await tools.run('write_file', { path: 'src/sum.cjs', content: 'first' });
  assert.equal(first.ok, true);
  assert.equal(tools.toolActivity(), true);
  assert.equal((await tools.run('write_file', { path: 'src/sum.cjs', content: 'replacement' })).ok, false);
  assert.equal((await tools.run('write_file', { path: 'src/sum.cjs', content: 'replacement', expectedSha256: '0'.repeat(64) })).ok, false);
  assert.equal((await tools.run('run_node_tests', { paths: ['src/sum.test.cjs'] })).ok, true);
  assert.equal(tools.verificationSucceeded(), true);
  assert.equal(receipts.at(-1).kind, 'test');
  assert.equal(receipts.at(-1).exitCode, 0);
  assert.equal((await tools.run('write_file', { path: 'src/sum.cjs', content: 'replacement', expectedSha256: first.sha256 })).ok, true);
  assert.equal(tools.verificationSucceeded(), false);
  assert.equal(await fs.readFile(path.join(project.target, 'src/sum.cjs'), 'utf8'), 'replacement');
});

test('fails closed on test options, sandbox errors and cancelled calls', async t => {
  const { project } = await setup(t);
  let invocations = 0;
  const tools = createNvidiaTools({ project, writable: true, async testNode() {
    invocations++;
    return { exitCode: null, output: 'Sandbox unavailable' };
  } });
  await fs.writeFile(path.join(project.target, 'sum.test.cjs'), 'throw new Error("never executed outside isolation")');
  assert.equal((await tools.run('run_node_tests', { paths: ['--require', 'sum.test.cjs'] })).ok, false);
  assert.equal(invocations, 0);
  assert.equal((await tools.run('run_node_tests', { paths: ['sum.test.cjs'] })).ok, false);
  assert.equal(invocations, 1);
  assert.equal(tools.verificationSucceeded(), false);
  const signal = AbortSignal.abort();
  assert.equal((await tools.run('write_file', { path: 'sum.cjs', content: 'cancelled' }, signal)).ok, false);
  await assert.rejects(fs.stat(path.join(project.target, 'sum.cjs')), { code: 'ENOENT' });
});

test('default writable tools require an isolated local Node runner', async t => {
  const { project } = await setup(t);
  const tools = createNvidiaTools({ project, writable: true });
  if (!nvidiaTestSandboxAvailable()) {
    assert.match((await tools.run('write_file', { path: 'a.test.cjs', content: 'denied' })).error, /no está disponible/);
    await assert.rejects(fs.stat(path.join(project.target, 'a.test.cjs')), { code: 'ENOENT' });
    return;
  }
  const hostNetwork = await fs.readlink('/proc/self/ns/net');
  const seed = `const assert = require('node:assert/strict');\nconst fs = require('node:fs');\n`
    + `require('node:test')('network namespace and secrets stay isolated', () => {\n`
    + `assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), ${JSON.stringify(hostNetwork)});\n`
    + `assert.equal(process.env.NVIDIA_API_KEY, undefined);\n`
    + `assert.equal(fs.existsSync('.env'), false);\n`
    + `});\n`;
  await fs.writeFile(path.join(project.target, '.env'), 'NVIDIA_API_KEY=mock-key');
  assert.equal((await tools.run('write_file', { path: 'a.test.cjs', content: seed })).ok, true);
  const receipt = await tools.run('run_node_tests', { paths: ['a.test.cjs'] });
  assert.equal(receipt.ok, true, receipt.output || receipt.error);
  assert.equal(tools.verificationSucceeded(), true);
});

test('the isolated Node runner stops after excess output and honors cancellation', async t => {
  const { project } = await setup(t);
  const signal = AbortSignal.abort();
  assert.equal((await runIsolatedNodeTests({ directory: project.target, paths: [], signal })).exitCode, null);
  if (!nvidiaTestSandboxAvailable()) return;
  await fs.writeFile(path.join(project.target, 'limit.test.cjs'),
    `require('node:test')('bounded output', () => console.log('x'.repeat(32 * 1024)));\n`);
  const overflow = await runIsolatedNodeTests({ directory: project.target, paths: ['limit.test.cjs'] });
  assert.equal(overflow.exitCode, null);
  assert.match(overflow.output, /salida.*límite/);
  await fs.writeFile(path.join(project.target, 'wait.test.cjs'),
    `require('node:test')('cancel test', () => new Promise(resolve => setTimeout(resolve, 15_000)));\n`);
  const stopped = await runIsolatedNodeTests({ directory: project.target, paths: ['wait.test.cjs'], signal: AbortSignal.timeout(100) });
  assert.equal(stopped.exitCode, null);
  assert.match(stopped.output, /interrumpidas/);
});
