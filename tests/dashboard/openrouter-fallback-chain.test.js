'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');

const FIRST = 'nvidia/nemotron-3.5-super-vl:free';
const SECOND = 'meta-llama/llama-3.3-70b-instruct:free';

function setup(t, { nvidia, openrouter, fallbackList }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-fallback-chain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'projects', 'demo');
  fs.mkdirSync(target, { recursive: true });
  const calls = [];
  const events = [];
  const runtime = createRuntime({
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex',
    nvidiaApiKey: 'k1', openRouterApiKey: 'k2', openRouterFallbackList: fallbackList,
    nvidiaWorkspaceRoot: root, nvidiaSandboxAvailable: () => true,
    nvidiaFetch: async () => { calls.push('nvidia'); return nvidia(); },
    openRouterFetch: async (url, request) => {
      const model = JSON.parse(request.body).model;
      calls.push(model);
      return openrouter(model);
    },
  });
  const run = () => runtime.chat({
    project: { name: 'Demo', mode: 'existing', target },
    conversation: { messages: [] }, text: 'Hola', onEvent: event => events.push(event),
  });
  return { run, calls, events };
}

const ok = () => Response.json({ choices: [{ message: { role: 'assistant',
  content: JSON.stringify({ text: 'listo' }) }, finish_reason: 'stop' }] });
const fail = status => () => Response.json({ error: { message: 'x' } }, { status });

test('NVIDIA caído (503) pasa al primer respaldo de OpenRouter', async t => {
  const app = setup(t, { nvidia: fail(503), openrouter: ok });
  await app.run();
  assert.deepEqual(app.calls.slice(0, 2), ['nvidia', FIRST]);
  assert.ok(app.events.some(event => event.kind === 'model-fallback'));
});

test('la lista configurable se recorre en orden hasta un modelo que responde', async t => {
  const app = setup(t, {
    nvidia: fail(429), fallbackList: `${FIRST}, ${SECOND}, no-valido`,
    openrouter: model => model === FIRST ? fail(503)() : ok(),
  });
  await app.run();
  assert.deepEqual(app.calls.slice(0, 3), ['nvidia', FIRST, SECOND]);
});

test('un error de autenticación no activa el fallback', async t => {
  const app = setup(t, { nvidia: fail(401), openrouter: ok });
  await assert.rejects(app.run());
  assert.deepEqual(app.calls, ['nvidia']);
});
