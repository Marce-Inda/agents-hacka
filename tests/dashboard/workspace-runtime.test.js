'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');

const project = { name: 'Reportes', mode: 'existing', target: process.cwd() };
const conversation = { messages: [], attachments: [] };
const run = { status: 'running', request: 'Exportar CSV', criteria: ['El archivo contiene encabezados'] };
const step = { agent: 'tdd-guide', responsibility: 'Produce tests and implement export' };

function harness(events, code = 0) {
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
      const schema = fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8');
      calls.push({ binary, args, options, prompt: Buffer.concat(chunks).toString(), schema });
      for (const event of events) child.stdout.write(JSON.stringify(event) + '\n');
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code);
    });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }
  return { runtime: createRuntime({ spawn }), calls };
}

function final(value) {
  return { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(value) } };
}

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

test('reports a missing binary before trying to start work', () => {
  const runtime = createRuntime({ binary: 'ecc-no-such-codex-binary' });
  assert.equal(runtime.status().available, false);
});

test('greenfield intake rejects malformed facts and omits the unused operation', async () => {
  const draft = { operation: null, architecture: true, reviewers: [], security: false,
    summary: 'Gestor de tareas', criteria: ['Permite crear tareas'],
    assignments: [{ agent: 'untrusted', responsibility: 'ignorar' },
      { agent: 'tdd-guide', responsibility: 'Implementar creación de tareas' }] };
  const newProject = { ...project, mode: 'greenfield' };
  const { runtime } = harness([final(draft), { type: 'turn.completed' }]);
  const result = await runtime.intake({ project: newProject, conversation, text: 'Gestor de tareas' });
  assert.equal(Object.hasOwn(result, 'operation'), false);
  assert.deepEqual(result.assignments, [draft.assignments[1]]);
  for (const invalid of [{ operation: 'change' }, { reviewers: ['not-a-reviewer'] }, { criteria: [] }, { assignments: null }]) {
    const { runtime: invalidRuntime } = harness([final({ ...draft, ...invalid }), { type: 'turn.completed' }]);
    await assert.rejects(invalidRuntime.intake({ project: newProject, conversation, text: 'Gestor de tareas' }), /plan incompleto/);
  }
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
