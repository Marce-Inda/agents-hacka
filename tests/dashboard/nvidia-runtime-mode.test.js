'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');

test('direct NVIDIA readiness uses its own key and does not require Codex CLI', () => {
  const options = {
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex', openRouterApiKey: '',
    nvidiaWorkspaceRoot: os.tmpdir(), nvidiaSandboxAvailable: () => true,
  };
  assert.equal(createRuntime({ ...options, nvidiaApiKey: '' }).status().available, false);
  assert.match(createRuntime({ ...options, nvidiaApiKey: '' }).status().detail, /NVIDIA_API_KEY/);
  assert.deepEqual(createRuntime({ ...options, nvidiaApiKey: 'test-key' }).status(), {
    available: true,
    provider: 'NVIDIA',
    detail: 'NVIDIA directo. Los turnos usan la API de NVIDIA.',
  });
  const unsupported = createRuntime({
    ...options, nvidiaApiKey: 'test-key', nvidiaSandboxAvailable: () => false,
  }).status();
  assert.equal(unsupported.available, false);
  assert.match(unsupported.detail, /aislado/);
  const withBackup = createRuntime({
    ...options, nvidiaApiKey: 'test-key', openRouterApiKey: 'openrouter-test-key',
  }).status();
  assert.equal(withBackup.available, true);
  assert.match(withBackup.detail, /respaldo gratuito de OpenRouter/);
});

test('direct NVIDIA rejects an external project before any provider request', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-nvidia-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const managed = path.join(root, 'dashboard', 'projects');
  const external = path.join(root, 'external');
  fs.mkdirSync(managed, { recursive: true });
  fs.mkdirSync(external);
  const redirected = path.join(managed, 'redirected');
  fs.symlinkSync(external, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  const runtime = createRuntime({
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex', nvidiaApiKey: 'test-key',
    nvidiaWorkspaceRoot: path.dirname(managed), nvidiaSandboxAvailable: () => true,
    nvidiaFetch() { assert.fail('The provider must not be contacted for this project'); },
  });
  for (const target of [external, redirected, managed]) {
    await assert.rejects(runtime.chat({
      project: { name: 'External', mode: 'existing', target },
      conversation: { messages: [] }, text: 'Resume este proyecto',
    }), /carpeta administrada por el dashboard/);
  }
});
