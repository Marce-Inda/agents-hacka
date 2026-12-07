'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createWorkspaceService } = require('../../scripts/dashboard/workspace-service.cjs');

function setup(runtimeOverrides = {}) {
  const project = { id: 'p', name: 'Reportes', mode: 'existing', target: process.cwd(), conversations: [] };
  let record = { id: 'c', projectId: 'p', title: 'Nueva conversación', messages: [], attachments: [], run: null, busy: false };
  const calls = [];
  const store = {
    listProjects: () => [project],
    getProject: () => project,
    getConversation: () => structuredClone(record),
    saveConversation: value => { record = structuredClone(value); return value; },
    updateConversation: (_id, transform, options = {}) => {
      const updated = structuredClone(record);
      updated.attachments.push(...(options.files || []).map(file => ({ path: file.path, absolutePath: '/private/' + file.path })));
      record = structuredClone(transform(updated));
      return structuredClone(record);
    },
    addAttachments: (_id, files) => {
      record.attachments.push(...files.map(file => ({ path: file.path, absolutePath: '/private/' + file.path })));
      return structuredClone(record);
    },
  };
  const runtime = {
    status: () => ({ available: true, detail: 'Test' }),
    async intake({ text, onEvent }) {
      calls.push(['intake', text]);
      onEvent({ kind: 'observation', text: 'Inspección del repositorio' });
      return { operation: 'feature', reviewers: ['react-reviewer'], summary: 'Exportar reportes', criteria: ['Descarga un CSV'] };
    },
    async execute({ step, onEvent }) {
      calls.push(['execute', step.agent]);
      onEvent({ kind: 'verification', text: 'Verificación registrada' });
      return { verified: true, text: 'Evidencia para ' + step.agent };
    },
    async chat({ text }) { calls.push(['chat', text]); return 'Respuesta'; },
    ...runtimeOverrides,
  };
  return { store, calls, service: createWorkspaceService({
    store, runtime, capture: () => ({ files: new Map(), complete: true }),
  }) };
}

async function waitForIdle(service) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const { conversation } = service.getConversation('c');
    if (!conversation.busy) return conversation;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Workspace job did not finish');
}

test('shows the selected agents and requires approval before executing milestones', async () => {
  const { service, calls } = setup();
  service.postMessage('c', { text: 'Agregar CSV', kind: 'plan', files: [{ path: 'brief.md' }] });
  const proposed = await waitForIdle(service);
  assert.equal(proposed.run.status, 'awaiting_approval');
  assert.equal(proposed.run.progress.percent, 40);
  assert.deepEqual(calls, [['intake', 'Agregar CSV'], ['execute', 'code-explorer'], ['execute', 'planner']]);
  assert.match(proposed.run.steps[1].result, /planner/);
  assert.deepEqual(proposed.attachments, [{ path: 'brief.md' }]);
  assert.deepEqual(proposed.run.steps.map(step => step.agent),
    ['code-explorer', 'planner', 'tdd-guide', 'code-reviewer', 'react-reviewer']);
  assert.throws(() => service.approve('c', { runId: 'stale' }), { statusCode: 409 });
  service.approve('c', { runId: proposed.run.id });
  const done = await waitForIdle(service);
  assert.equal(done.run.status, 'completed');
  assert.deepEqual(done.run.progress, { completed: 5, total: 5, percent: 100 });
  assert.ok(done.run.steps.every(step => step.startedAt && step.finishedAt && step.events.length));
});

test('blocks on missing verification and keeps subsequent agents queued', async () => {
  const { service } = setup({
    async execute({ step }) {
      return { verified: step.agent !== 'tdd-guide', text: 'Resultado de ' + step.agent };
    },
  });
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const planned = await waitForIdle(service);
  service.approve('c', { runId: planned.run.id });
  const done = await waitForIdle(service);
  assert.equal(done.run.status, 'blocked');
  assert.equal(done.run.progress.percent, 40);
  assert.deepEqual(done.run.steps.map(step => step.status), ['completed', 'completed', 'blocked', 'queued', 'queued']);
  assert.match(done.run.error, /Resultado de tdd-guide/);
});

test('chat reads context without approving or replacing the plan', async () => {
  const { service, calls } = setup();
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const planned = await waitForIdle(service);
  service.postMessage('c', { kind: 'chat', text: '¿Por qué React?' });
  const replied = await waitForIdle(service);
  assert.equal(replied.run.id, planned.run.id);
  assert.equal(replied.run.status, 'awaiting_approval');
  assert.equal(replied.messages.at(-1).text, 'Respuesta');
  assert.deepEqual(calls.at(-1), ['chat', '¿Por qué React?']);
});

test('chat messages and run events survive when both jobs are active', async () => {
  let resume;
  const hold = new Promise(resolve => { resume = resolve; });
  const { service } = setup({
    async execute({ step, onEvent }) {
      if (step.agent === 'tdd-guide') await hold;
      onEvent({ kind: 'test', text: 'Resultado de ' + step.agent });
      return { verified: true, text: 'Revisado' };
    },
  });
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const planned = await waitForIdle(service);
  service.approve('c', { runId: planned.run.id });
  service.postMessage('c', { kind: 'chat', text: '¿Cómo va?' });
  assert.throws(() => service.postMessage('c', { kind: 'plan', text: 'Cambiar pedido' }), { statusCode: 409 });
  resume();
  const finished = await waitForIdle(service);
  assert.ok(finished.messages.some(message => message.text === 'Respuesta'));
  assert.ok(finished.run.steps.find(step => step.agent === 'tdd-guide').events.some(event => event.kind === 'test'));
  assert.equal(finished.run.progress.percent, 100);
});

test('marks a persisted in-flight execution interrupted after a server restart', () => {
  const { service, store } = setup();
  store.saveConversation({
    ...store.getConversation(),
    busy: true,
    run: { status: 'running', steps: [{ status: 'running' }], events: [] },
  });
  const { conversation } = service.getConversation('c');
  assert.equal(conversation.busy, false);
  assert.equal(conversation.run.status, 'blocked');
  assert.equal(conversation.run.steps[0].status, 'blocked');
});
