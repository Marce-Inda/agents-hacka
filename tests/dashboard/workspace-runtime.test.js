'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');

const project = { name: 'Reportes', mode: 'existing', target: process.cwd() };
const conversation = { messages: [], attachments: [] };
const run = { status: 'running', request: 'Exportar CSV', criteria: ['El archivo contiene encabezados'] };
const step = { agent: 'tdd-guide', responsibility: 'Produce tests and implement export' };

function harness(events, code = 0, options = {}) {
  const calls = [];
  function spawn(binary, args, options) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.pid = 4242;
    child.kill = () => {};
    const chunks = [];
    child.stdin.on('data', chunk => chunks.push(chunk));
    child.stdin.on('end', () => {
      const schemaIndex = args.indexOf('--output-schema');
      const schema = schemaIndex < 0 ? null : fs.readFileSync(args[schemaIndex + 1], 'utf8');
      calls.push({ binary, args, options, prompt: Buffer.concat(chunks).toString(), schema });
      const replies = typeof events === 'function' ? events(calls.length) : events;
      for (const event of replies) child.stdout.write(JSON.stringify(event) + '\n');
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code);
    });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }
  return { runtime: createRuntime({ ...options, spawn }), calls };
}

function final(value) {
  return { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(value) } };
}

const nvidia = { modelMode: 'nvidia', modelUrl: 'http://127.0.0.1:4000/v1', modelToken: 'fixture-local-token',
  credentialDirectory: os.tmpdir() };
const dualProvider = { ...nvidia, openRouterUrl: 'http://127.0.0.1:4001/v1' };
const providerError = message => ({ type: 'turn.failed', error: { message } });
const completed = value => [final(value), { type: 'turn.completed' }];
const attemptedModels = calls => calls.map(({ args }) => args[args.indexOf('--model') + 1]);

test('gateway metering uses a scoped token and reports attempts and failures', async () => {
  const events = [];
  let config;
  let closed = false;
  const { runtime, calls } = harness(() => {
    config.onRequest('started');
    config.onRequest('failed');
    config.onRequest('started');
    return completed({ text: 'Listo' });
  }, 0, {
    ...nvidia,
    openUsageProxy: async options => {
      config = options;
      return { url: 'http://127.0.0.1:35123/v1', close: () => { closed = true; } };
    },
  });
  assert.equal(await runtime.chat({ project, conversation, text: '¿Listo?', onEvent: event => events.push(event) }), 'Listo');
  assert.equal(config.token, nvidia.modelToken);
  assert.notEqual(config.clientToken, nvidia.modelToken);
  assert.equal(calls[0].options.env.ECC_DASHBOARD_MODEL_TOKEN, config.clientToken);
  assert.ok(calls[0].args.includes('model_providers.ecc_nvidia.base_url="http://127.0.0.1:35123/v1"'));
  assert.deepEqual(events.filter(event => event.kind === 'model-request'), [
    { kind: 'model-request', provider: 'nvidia', phase: 'started' },
    { kind: 'model-request', provider: 'nvidia', phase: 'failed' },
    { kind: 'model-request', provider: 'nvidia', phase: 'started' },
  ]);
  assert.ok(closed);
});

test('gateway metering startup failure preserves the configured provider route', async () => {
  const { runtime, calls } = harness(completed({ text: 'Listo' }), 0, {
    ...nvidia, openUsageProxy: async () => { throw new Error('temporary bind failure'); },
  });
  const observed = [];
  await runtime.chat({ project, conversation, text: '¿Listo?', onEvent: event => observed.push(event) });
  assert.ok(calls[0].args.includes('model_providers.ecc_nvidia.base_url="http://127.0.0.1:4000/v1"'));
  assert.ok(observed.some(event => event.kind === 'model-usage-unavailable'));
  assert.ok(!observed.some(event => event.kind === 'model-request'));
});

test('OpenRouter follows the NVIDIA chain and receives only a pinned free model', async () => {
  const { runtime, calls } = harness(attempt => attempt <= 3
    ? [providerError('HTTP 503 Service Unavailable')] : completed({ text: 'Listo' }), 0, dualProvider);
  const events = [];
  assert.equal(await runtime.chat({ project, conversation, text: '¿Terminó?', onEvent: event => events.push(event) }), 'Listo');
  assert.deepEqual(attemptedModels(calls), [
    'nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    'nvidia/nemotron-3-ultra-550b-a55b', 'recursive/flint-v1.1:free',
  ]);
  assert.ok(calls[3].args.includes('model_providers.ecc_openrouter.base_url="http://127.0.0.1:4001/v1"'));
  assert.equal(calls[3].options.env.OPENROUTER_API_KEY, undefined);
  assert.equal(events.filter(event => event.kind === 'model').at(-1).provider, 'openrouter');
  assert.match(events.filter(event => event.kind === 'model-fallback').at(-1).text, /OpenRouter/);
});

test('a shared NVIDIA quota skips its remaining models and exhausted OpenRouter quota stops', async () => {
  const { runtime, calls } = harness([providerError('Quota exceeded. Check your plan and billing details.')], 0, dualProvider);
  await assert.rejects(runtime.chat({ project, conversation, text: '¿Terminó?' }),
    { message: /OpenRouter.*cuota compartida/, retryableProviderFailure: true });
  assert.deepEqual(attemptedModels(calls), ['nvidia/nemotron-3.5-lightning-30b-a3b', 'recursive/flint-v1.1:free']);
});

test('a shared quota cannot switch providers after a writable turn starts a tool', async () => {
  const { runtime, calls } = harness([
    { type: 'item.started', item: { type: 'command_execution', command: 'touch report.js' } },
    providerError('HTTP 429 shared quota exceeded'),
  ], 0, dualProvider);
  await assert.rejects(runtime.execute({ project, conversation, run, step, canRetryWritable: () => true }),
    /pudo haber realizado cambios/);
  assert.deepEqual(attemptedModels(calls), ['nvidia/nemotron-3.5-super-vl-120b-a12b']);
});

test('advanced text work can fall back to Flint when Particle hits a model limit', async () => {
  const { runtime, calls } = harness(attempt => {
    if (attempt === 1) return [providerError('Quota exceeded. Check your plan and billing details.')];
    if (attempt === 2) return [providerError('rate limit exceeded: Provider returned error')];
    return [
      { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0 } },
      ...completed({ text: 'Listo', verified: true, evidence: ['Tests'] }),
    ];
  }, 0, dualProvider);
  assert.equal((await runtime.execute({ project, conversation, run, step, canRetryWritable: () => true })).verified, true);
  assert.deepEqual(attemptedModels(calls), [
    'nvidia/nemotron-3.5-super-vl-120b-a12b', 'particle-ai/particle-1:free', 'recursive/flint-v1.1:free',
  ]);
});

test('image work skips text-only backups and a remote OpenRouter gateway is rejected', async () => {
  const { runtime, calls } = harness(attempt => attempt === 1 ? [providerError('HTTP 503')] : completed({ text: 'Listo' }),
    0, dualProvider);
  await runtime.chat({ project, conversation: { ...conversation, attachments: [{ path: 'vista.png' }] }, text: '¿Qué ves?' });
  assert.deepEqual(attemptedModels(calls), ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'particle-ai/particle-1:free']);
  const remote = harness([], 0, { ...dualProvider, openRouterUrl: 'https://openrouter.ai/api/v1' });
  await assert.rejects(remote.runtime.chat({ project, conversation, text: '¿Terminó?' }), /OpenRouter.*local/);
  assert.equal(remote.calls.length, 0);
});

test('NVIDIA tries the next compatible model on rate limit and reports attempts without raw errors', async () => {
  const { runtime, calls } = harness(attempt => attempt === 1
    ? [providerError('HTTP 429: nvapi-redact-this-diagnostic')] : completed({ text: 'Listo' }), 0, nvidia);
  const events = [];
  assert.equal(await runtime.chat({ project, conversation, text: '¿Terminó?', onEvent: event => events.push(event) }), 'Listo');
  assert.deepEqual(attemptedModels(calls), [
    'nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  ]);
  assert.ok(calls[0].args.includes('model_providers.ecc_nvidia.wire_api="responses"'));
  assert.equal(calls[0].args.includes('--output-schema'), true);
  assert.equal(calls[0].options.env.NVIDIA_API_KEY, undefined);
  assert.deepEqual(events.map(event => event.kind), ['model', 'model-fallback', 'model']);
  assert.doesNotMatch(JSON.stringify(events), /nvapi-redact/);
});

test('NVIDIA tries another model when a read-only answer fails its schema', async () => {
  const { runtime, calls } = harness(attempt => completed(attempt === 1 ? { wrong: true } : { text: 'Listo' }), 0, nvidia);
  assert.equal(await runtime.chat({ project, conversation, text: '¿Terminó?' }), 'Listo');
  assert.equal(calls.length, 2);
});

test('NVIDIA escalates an existing project plan when intake detects architectural scope', async () => {
  const plan = { operation: 'feature', architecture: true, reviewers: [], security: false,
    summary: 'Introducir el módulo de reportes', criteria: ['Un reporte puede exportarse'], assignments: [] };
  const { runtime, calls } = harness(completed(plan), 0, nvidia);
  assert.deepEqual(await runtime.intake({ project, conversation, text: plan.summary }), plan);
  assert.deepEqual(attemptedModels(calls), ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3.5-super-vl-120b-a12b']);
});

test('NVIDIA stops the cascade after a command starts in a writable stage', async () => {
  const { runtime, calls } = harness([
    { type: 'item.started', item: { type: 'command_execution', command: 'touch report.js' } },
    providerError('HTTP 503 Service Unavailable'),
  ], 0, nvidia);
  await assert.rejects(runtime.execute({ project, conversation, run, step, canRetryWritable: () => true }),
    /pudo haber realizado cambios/);
  assert.equal(calls.length, 1);
});

test('NVIDIA only retries a writable stage before tool activity and with an unchanged workspace', async () => {
  const { runtime, calls } = harness(attempt => attempt === 1 ? [providerError('HTTP 503 Service Unavailable')] : [
    { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0 } },
    ...completed({ text: 'Listo', verified: true, evidence: ['Tests'] }),
  ], 0, nvidia);
  assert.equal((await runtime.execute({ project, conversation, run, step, canRetryWritable: () => true })).verified, true);
  assert.deepEqual(attemptedModels(calls), ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia/nemotron-3-ultra-550b-a55b']);
  assert.equal(calls[0].args.includes('--output-schema'), false);
  assert.match(calls[0].prompt, /"required":\["text","verified","evidence"\]/);
  const changed = harness([providerError('HTTP 503 Service Unavailable')], 0, nvidia);
  await assert.rejects(changed.runtime.execute({ project, conversation, run, step, canRetryWritable: () => false }),
    /pudo haber realizado cambios/);
  assert.equal(changed.calls.length, 1);
});

test('NVIDIA blocks on missing gateway credentials and rejects a remote gateway URL', async () => {
  const { runtime, calls } = harness([providerError('HTTP 401 Unauthorized')], 0, nvidia);
  await assert.rejects(runtime.chat({ project, conversation, text: '¿Terminó?' }), /autenticación/);
  assert.equal(calls.length, 1);
  const missingToken = harness([], 0, { ...nvidia, modelToken: '' });
  assert.equal(missingToken.runtime.status().available, false);
  const remote = harness([], 0, { ...nvidia, modelUrl: 'https://example.com/v1' });
  assert.equal(remote.runtime.status().available, false);
  await assert.rejects(remote.runtime.chat({ project, conversation, text: '¿Terminó?' }), /local/);
  assert.equal(remote.calls.length, 0);
});

test('NVIDIA never retries shared quotas and bounds model-specific failures to the free route', async () => {
  const limited = harness([providerError('HTTP 429 account quota exceeded')], 0, nvidia);
  await assert.rejects(limited.runtime.chat({ project, conversation, text: '¿Terminó?' }), /cuota compartida/);
  assert.equal(limited.calls.length, 1);
  const busy = harness([providerError('HTTP 503 Service Unavailable')], 0, nvidia);
  await assert.rejects(busy.runtime.chat({ project, conversation, text: '¿Terminó?' }), /no está disponible/);
  assert.equal(busy.calls.length, 3);
  assert.ok(attemptedModels(busy.calls).every(model => model.startsWith('nvidia/')));
});

test('NVIDIA refuses a project containing the dashboard credential files', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-credential-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(folder, '.env'), 'NVIDIA_API_KEY=test-secret');
  const { runtime, calls } = harness([], 0, { ...nvidia, credentialDirectory: folder });
  await assert.rejects(runtime.chat({ project: { ...project, target: folder }, conversation, text: '¿Terminó?' }),
    /contiene los archivos de credenciales/);
  assert.equal(calls.length, 0);
});

test('the fallback protects credentials inside a parent workspace through a directory alias', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-credential-alias-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const target = path.join(folder, 'project');
  const credentials = path.join(target, 'dashboard');
  const credentialDirectory = path.join(folder, 'alias');
  fs.mkdirSync(credentials, { recursive: true });
  fs.writeFileSync(path.join(credentials, '.env.nvidia.local'), 'ECC_DASHBOARD_MODEL_TOKEN=test-secret');
  fs.symlinkSync(credentials, credentialDirectory, 'junction');
  const { runtime, calls } = harness([], 0, { ...dualProvider, credentialDirectory });
  await assert.rejects(runtime.chat({ project: { ...project, target }, conversation, text: '¿Terminó?' }),
    /contiene los archivos de credenciales/);
  assert.equal(calls.length, 0);
});

test('intake is read-only and returns strict structured facts', async () => {
  const result = { operation: 'feature', architecture: false, reviewers: ['react-reviewer'],
    security: false, summary: 'Exportar CSV', criteria: ['El archivo contiene encabezados'],
    assignments: [{ agent: 'react-reviewer', responsibility: 'Revisar el flujo en Reports.jsx' }] };
  const { runtime, calls } = harness([final(result), { type: 'turn.completed' }]);
  assert.deepEqual(await runtime.intake({ project, conversation, text: 'Exportar CSV' }), result);
  const { args, options, prompt, schema } = calls[0];
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(options.shell, false);
  assert.equal(args.includes('Exportar CSV'), false);
  assert.match(prompt, /Exportar CSV/);
  assert.equal(JSON.parse(schema).additionalProperties, false);
  assert.ok(JSON.parse(schema).properties.reviewers.items.enum.includes('react-reviewer'));
});

test('reports PID before sending an approved prompt and waits for close on stream failure', async () => {
  const { runtime, calls } = harness([
    { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0 } },
    final({ text: 'Listo', verified: true, evidence: ['Pruebas correctas'] }),
    { type: 'turn.completed' },
  ]);
  const observed = [];
  await runtime.execute({
    project, conversation, run, step,
    onSpawn: pid => { assert.equal(calls.length, 0); observed.push(pid); },
  });
  assert.deepEqual(observed, [4242]);

  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const lifecycle = [];
  child.kill = () => {
    lifecycle.push('kill');
    setImmediate(() => {
      lifecycle.push('close');
      child.emit('close', null);
    });
  };
  const stopping = createRuntime({ spawn: () => child }).chat({ project, conversation, text: '¿Terminó?' });
  child.stderr.emit('error', new Error('fixture'));
  await assert.rejects(stopping, /leer la salida/);
  assert.deepEqual(lifecycle, ['kill', 'close']);
});

test('execution reports only meaningful bounded evidence and writes only for implementation', async () => {
  const events = [{ type: 'item.started', item: { type: 'command_execution', command: 'npm test --token=secret' } },
    { type: 'item.completed', item: { type: 'file_change', changes: [
      { path: 'src/report.js' }, { path: '../out-of-scope.txt' }, { path: '.env.production' },
    ] } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'npm test --token=secret', exit_code: 0 } },
    final({ text: 'Export implemented', verified: true, evidence: ['Tests passed'] }),
    { type: 'turn.completed' }];
  const { runtime, calls } = harness(events);
  const observed = [];
  assert.deepEqual(await runtime.execute({ project, conversation, run, step, onEvent: event => observed.push(event) }),
    { text: 'Export implemented\nTests passed', verified: true });
  assert.equal(calls[0].args[calls[0].args.indexOf('--sandbox') + 1], 'workspace-write');
  assert.ok(observed.some(event => event.kind === 'test'));
  assert.ok(observed.some(event => event.kind === 'test' && event.text.includes('npm test')));
  assert.ok(observed.some(event => event.kind === 'file' && event.text.includes('src/report.js')));
  assert.doesNotMatch(JSON.stringify(observed), /token=secret|out-of-scope|\.env/);
  await runtime.execute({ project, conversation, run, step: { ...step, agent: 'code-reviewer' } });
  assert.equal(calls[1].args[calls[1].args.indexOf('--sandbox') + 1], 'read-only');
});

test('an exit failure or absent verification cannot mark an agent approved', async () => {
  const failedExit = harness([final({ text: 'Looks complete', verified: true, evidence: ['Checks'] })], 1);
  await assert.rejects(failedExit.runtime.execute({ project, conversation, run, step }), /Codex/);
  const missingEvidence = harness([final({ text: 'Looks complete', verified: true, evidence: [] }), { type: 'turn.completed' }]);
  assert.equal((await missingEvidence.runtime.execute({ project, conversation, run, step })).verified, false);
  const malformed = harness([final({ text: 'Looks complete' }), { type: 'turn.completed' }]);
  await assert.rejects(malformed.runtime.execute({ project, conversation, run, step }), /verificación/);
});

test('chat runs read-only and requires a completed turn', async () => {
  const { runtime, calls } = harness([final({ text: '¿Quieres incluir fechas?' }), { type: 'turn.completed' }]);
  const observed = { ...run, steps: [{ agent: 'tdd-guide', status: 'running', events: [{ text: 'Prueba iniciada' }] }] };
  assert.equal(await runtime.chat({ project, conversation: { ...conversation, run: observed }, text: '¿Qué falta?' }),
    '¿Quieres incluir fechas?');
  assert.equal(calls[0].args[calls[0].args.indexOf('--sandbox') + 1], 'read-only');
  assert.match(calls[0].prompt, /"completed":0,"total":1/);
  assert.match(calls[0].prompt, /Prueba iniciada/);
  const truncated = harness([final({ text: '¿Quieres incluir fechas?' })]);
  await assert.rejects(truncated.runtime.chat({ project, conversation, text: '¿Qué falta?' }), /turno/);
});

test('a new conversation receives the project brief and verified checkpoint as data', async () => {
  const prepared = {
    ...project,
    continuity: {
      brief: { objective: 'Entregar un demo usable', demo: 'Exportar reportes', decisions: ['Usar CSV'],
        mustHave: ['Abrir el reporte'], niceToHave: ['Tema oscuro'] },
      checkpoint: { status: 'blocked', summary: 'Reportes', next: { responsibility: 'Verificar el exportador' },
        steps: [{ agent: 'tdd-guide', status: 'completed', result: 'npm test correcto nvapi-fixture-secret' }] },
    },
  };
  const { runtime, calls } = harness(completed({ text: 'Listo' }));
  await runtime.chat({ project: prepared, conversation, text: '¿Dónde quedamos?' });
  assert.match(calls[0].prompt, /Entregar un demo usable/);
  assert.match(calls[0].prompt, /Verificar el exportador/);
  assert.match(calls[0].prompt, /npm test correcto \[redactado\]/);
  assert.doesNotMatch(calls[0].prompt, /nvapi-fixture-secret/);
});

test('an interrupted write instructs the agent to inspect existing partial work first', async () => {
  const receipt = { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0 } };
  const { runtime, calls } = harness([receipt, ...completed({ text: 'Listo', verified: true, evidence: ['Pruebas'] })]);
  await runtime.execute({ project, conversation, run: { ...run, resumedStep: '3' }, step: { ...step, id: '3' } });
  assert.match(calls[0].prompt, /Inspecciona primero el estado actual/);
});

test('reports a missing binary before trying to start work', () => {
  const runtime = createRuntime({ binary: 'ecc-no-such-codex-binary' });
  assert.equal(runtime.status().available, false);
});

test('greenfield intake rejects malformed facts and omits the unused operation', async () => {
  const draft = { operation: null, architecture: true, reviewers: [], security: false,
    summary: 'Gestor de tareas', criteria: ['Permite crear tareas'],
    slices: [{ title: 'Crear y listar tareas', criteria: ['Permite crear tareas'] }],
    assignments: [{ agent: 'untrusted', responsibility: 'ignorar' },
      { agent: 'tdd-guide', responsibility: 'Implementar creación de tareas' }] };
  const newProject = { ...project, mode: 'greenfield' };
  const { runtime, calls } = harness([final(draft), { type: 'turn.completed' }]);
  const result = await runtime.intake({ project: newProject, conversation, text: 'Gestor de tareas' });
  assert.equal(Object.hasOwn(result, 'operation'), false);
  assert.deepEqual(result.assignments, [draft.assignments[1]]);
  assert.deepEqual(result.slices, draft.slices);
  assert.ok(JSON.parse(calls[0].schema).required.includes('slices'));
  for (const invalid of [{ operation: 'change' }, { reviewers: ['not-a-reviewer'] }, { criteria: [] }, { assignments: null },
    { slices: [] }, { slices: [{ title: 'Falta un criterio', criteria: [] }] }]) {
    const { runtime: invalidRuntime } = harness([final({ ...draft, ...invalid }), { type: 'turn.completed' }]);
    await assert.rejects(invalidRuntime.intake({ project: newProject, conversation, text: 'Gestor de tareas' }), /plan incompleto/);
  }
});

test('a writable MVP slice only receives its approved verification criteria', async () => {
  const receipt = { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0 } };
  const { runtime, calls } = harness([receipt, ...completed({ text: 'Listo', verified: true, evidence: ['Pruebas'] })]);
  const scoped = { ...step, title: 'Crear un reporte', criteria: ['Se puede guardar el primer reporte'] };
  await runtime.execute({ project, conversation, run: { ...run, criteria: ['Exporta a PDF en otra entrega'] }, step: scoped });
  assert.match(calls[0].prompt, /Se puede guardar el primer reporte/);
  assert.match(calls[0].prompt, /solo esta entrega/i);
  assert.doesNotMatch(calls[0].prompt, /Exporta a PDF en otra entrega/);
});

test('a failed turn never returns an answer despite exit code zero', async () => {
  const { runtime } = harness([final({ text: 'OK' }), { type: 'turn.failed' }]);
  await assert.rejects(runtime.chat({ project, conversation, text: '¿Qué falta?' }), /finalizó con error/);
});

test('surfaces provider usage limits without returning raw diagnostic text', async () => {
  const { runtime } = harness([{ type: 'turn.failed', error: { message: 'Usage limit reached, internal details' } }], 1);
  await assert.rejects(runtime.chat({ project, conversation, text: '¿Qué falta?' }),
    { message: 'La sesión de Codex alcanzó su límite de uso. Inténtalo cuando se restablezca.' });
});

test('implementation requires approval and a genuine successful test receipt', async () => {
  const claimed = final({ text: 'Listo', verified: true, evidence: ['Pruebas correctas'] });
  const receipts = [
    { type: 'item.completed', item: { type: 'command_execution', command: 'echo "npm test"', exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'npm test || true', exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'npm test &', exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 1 } },
  ];
  const { runtime, calls } = harness([...receipts, claimed, { type: 'turn.completed' }]);
  await assert.rejects(runtime.execute({ project, conversation, run: { ...run, status: 'planning' }, step }), /aprobado/);
  assert.equal(calls.length, 0);
  const result = await runtime.execute({ project, conversation, run, step });
  assert.equal(result.verified, false);
  assert.match(result.text, /no contiene una verificación/);

  const { runtime: readOnly, calls: planCalls } = harness([claimed, { type: 'turn.completed' }]);
  const finding = await readOnly.execute({
    project, conversation, run: { ...run, status: 'planning' }, step: { ...step, agent: 'planner' },
  });
  assert.equal(finding.verified, true);
  assert.match(planCalls[0].prompt, /antes de la aprobación/);
  assert.match(planCalls[0].prompt, /pruebas pendientes no bloquean un hito de planificación/);
  assert.equal(planCalls[0].args[planCalls[0].args.indexOf('--sandbox') + 1], 'read-only');
});

test('a test receipt must follow the last file change and represent an actual test invocation', async () => {
  const receipt = command => ({ type: 'item.completed', item: { type: 'command_execution', command, exit_code: 0 } });
  const draft = final({ text: 'Terminado', evidence: ['Prueba ejecutada'], verified: true });
  const { runtime } = harness([
    receipt('node --test'),
    { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'src/report.js' }] } },
    receipt('node --test --help'),
    draft,
    { type: 'turn.completed' },
  ]);
  assert.equal((await runtime.execute({ project, conversation, run, step })).verified, false);
});

test('recognizes a test executed directly after changing to the workspace directory', async () => {
  const { runtime } = harness([
    { type: 'item.completed', item: {
      type: 'command_execution', command: `/bin/bash -lc 'cd "${project.target}/folder with spaces" && node --test'`, exit_code: 0,
    } },
    final({ text: 'Terminado', evidence: ['Prueba pasa'], verified: true }),
    { type: 'turn.completed' },
  ]);
  assert.equal((await runtime.execute({ project, conversation, run, step })).verified, true);
});
