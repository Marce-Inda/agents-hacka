'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWorkspaceService } = require('../../scripts/dashboard/workspace-service.cjs');
const { createStore } = require('../../scripts/dashboard/workspace-store.cjs');

function setup(runtimeOverrides = {}, capture = () => ({ files: new Map(), complete: true }), mode = 'existing') {
  const project = { id: 'p', name: 'Reportes', mode, target: process.cwd(), conversations: [] };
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
  return { store, calls, runtime, service: createWorkspaceService({ store, runtime, capture }) };
}

async function waitForIdle(service, id = 'c') {
  for (let attempt = 0; attempt < 60; attempt++) {
    const { conversation } = service.getConversation(id);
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

test('persists the intended model, the actual model and the fallback reason for an agent', async () => {
  const lightning = 'nvidia/nemotron-3.5-lightning-30b-a3b';
  const superModel = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
  const { service } = setup({
    async execute({ step, onEvent }) {
      if (step.agent === 'code-explorer') {
        onEvent({ kind: 'model', text: 'Probando Lightning', model: lightning });
        onEvent({ kind: 'model-fallback', text: 'Lightning alcanzó el límite del modelo.' });
        onEvent({ kind: 'model', text: 'Probando Super', model: superModel });
      }
      return { verified: true, text: 'Resultado de ' + step.agent };
    },
  });
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const planned = await waitForIdle(service);
  const [explorer, planner] = planned.run.steps;
  assert.equal(explorer.plannedModel, lightning);
  assert.equal(explorer.model, superModel);
  assert.equal(explorer.events.find(event => event.kind === 'model-fallback').text, 'Lightning alcanzó el límite del modelo.');
  assert.equal(planner.model, undefined);
});

test('records NVIDIA and OpenRouter providers across a fallback', async () => {
  const lightning = 'nvidia/nemotron-3.5-lightning-30b-a3b';
  const flint = 'recursive/flint-v1.1:free';
  const { service } = setup({
    async execute({ step, onEvent }) {
      if (step.agent === 'code-explorer') {
        onEvent({ kind: 'model', provider: 'nvidia', model: lightning, text: 'Probando NVIDIA' });
        onEvent({ kind: 'model-fallback', text: 'NVIDIA alcanzó su cuota compartida.' });
        onEvent({ kind: 'model', provider: 'openrouter', model: flint, text: 'Probando OpenRouter' });
      }
      return { verified: true, text: 'Resultado de ' + step.agent };
    },
  });
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const { run: { steps: [explorer] } } = await waitForIdle(service);
  assert.equal(explorer.plannedModel, lightning);
  assert.equal(explorer.plannedProvider, 'nvidia');
  assert.equal(explorer.model, flint);
  assert.equal(explorer.modelProvider, 'openrouter');
  assert.equal(explorer.events.find(event => event.kind === 'model-fallback').text, 'NVIDIA alcanzó su cuota compartida.');
});

test('persists provider requests, including failed requests, by step and across the plan', async () => {
  const started = provider => ({ kind: 'model-request', provider, phase: 'started' });
  const failed = provider => ({ kind: 'model-request', provider, phase: 'failed' });
  const { service, store } = setup({
    async intake({ onEvent }) {
      onEvent(started('nvidia'));
      onEvent(started('nvidia'));
      return { operation: 'feature', summary: 'Exportar reportes', criteria: ['Descarga un CSV'] };
    },
    async execute({ step, onEvent }) {
      if (step.agent === 'code-explorer') {
        onEvent(started('nvidia'));
        onEvent(failed('nvidia'));
        onEvent(started('openrouter'));
        onEvent(started('../not-provider'));
      }
      return { verified: true, text: 'Resultado de ' + step.agent };
    },
  });
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const { run } = await waitForIdle(service);
  assert.deepEqual(run.intakeUsage, { nvidia: { requests: 2, failed: 0 } });
  assert.deepEqual(run.steps[0].usage, { nvidia: { requests: 1, failed: 1 }, openrouter: { requests: 1, failed: 0 } });
  assert.deepEqual(run.usage, { nvidia: { requests: 3, failed: 1 }, openrouter: { requests: 1, failed: 0 } });
  assert.deepEqual(store.getConversation().run.usage, run.intakeUsage);
});

test('resumes a later delivery without replay and reviews the complete surviving patch once', async () => {
  const workspace = new Map([['obsolete.js', 'previous']]);
  const capture = () => ({ files: new Map(workspace), complete: true });
  const called = [];
  let started;
  const secondStarted = new Promise(resolve => { started = resolve; });
  const { service, store, runtime } = setup({
    async intake() {
      called.push('intake');
      return { summary: 'Construir una agenda', criteria: ['Crear y ver un evento'], slices: [
        { title: 'Crear un evento', criteria: ['Guarda un evento'] },
        { title: 'Ver un evento', criteria: ['Se ve en la agenda'] },
      ], assignments: [{ agent: 'tdd-guide', responsibility: 'Implementar toda la agenda' }] };
    },
    async execute({ step, run }) {
      called.push(step.title ?? step.agent);
      if (step.title === 'Crear un evento') {
        workspace.set('event.js', 'first');
        workspace.set('temporary.js', 'intermediate');
        assert.match(step.responsibility, /Crear un evento/);
      }
      if (step.title === 'Ver un evento' && run.resumedStep !== step.id) {
        workspace.set('calendar.js', 'partial');
        started();
        return new Promise(() => {});
      }
      if (step.title === 'Ver un evento') {
        assert.equal(workspace.get('calendar.js'), 'partial');
        workspace.set('calendar.js', 'final');
        workspace.delete('temporary.js');
        workspace.delete('obsolete.js');
      }
      if (step.agent === 'code-reviewer') {
        assert.deepEqual(run.changes.files, [
          { path: 'calendar.js', kind: 'added' }, { path: 'event.js', kind: 'added' }, { path: 'obsolete.js', kind: 'deleted' },
        ]);
      }
      return { verified: true, text: 'Hito comprobado' };
    },
  }, capture, 'greenfield');
  service.postMessage('c', { kind: 'plan', text: 'Crear y ver eventos' });
  const { run: planned } = await waitForIdle(service);
  assert.deepEqual(planned.steps.map(step => step.title ?? step.agent),
    ['planner', 'architect', 'Crear un evento', 'Ver un evento', 'code-reviewer']);
  service.approve('c', { runId: planned.id });
  await secondStarted;
  const saved = store.getConversation();
  store.saveConversation({ ...saved, owner: null });
  const restarted = createWorkspaceService({ store, runtime, capture });
  const { run: interrupted } = restarted.getConversation('c').conversation;
  assert.deepEqual(interrupted.steps.map(step => step.status), ['completed', 'completed', 'completed', 'blocked', 'queued']);
  assert.deepEqual(interrupted.resume.changes.files, [{ path: 'calendar.js', kind: 'added' }]);
  assert.equal(interrupted.startWriteBaseline, undefined);
  restarted.resume('c', { runId: interrupted.id, reviewedChanges: true, reviewId: interrupted.resume.reviewId });
  const { run: finished } = await waitForIdle(restarted);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.steps[2].changes.total, 2);
  assert.equal(finished.steps[3].changes.total, 3);
  assert.deepEqual(called, ['intake', 'planner', 'architect', 'Crear un evento', 'Ver un evento', 'Ver un evento', 'code-reviewer']);
});

test('exhausted model quota pauses an approved delivery and retains partial changes for re-entry', async () => {
  const files = new Map();
  const called = [];
  const capture = () => ({ files: new Map(files), complete: true });
  const { service } = setup({
    async intake() {
      called.push('intake');
      return { summary: 'Agenda', criteria: ['Crear y listar'], slices: [
        { title: 'Crear', criteria: ['Guardar un evento'] }, { title: 'Listar', criteria: ['Mostrar el evento'] },
      ] };
    },
    async execute({ step, run }) {
      called.push(step.title ?? step.agent);
      if (step.title === 'Crear') files.set('crear.js', 'verified');
      if (step.title === 'Listar' && !run.resumedStep) {
        files.set('listar.js', 'partial');
        throw Object.assign(new Error('Se agotó la cuota gratuita.'), { retryableProviderFailure: true });
      }
      return { verified: true, text: 'Verificado' };
    },
  }, capture, 'greenfield');
  service.postMessage('c', { kind: 'plan', text: 'Crear una agenda' });
  const { run: planned } = await waitForIdle(service);
  service.approve('c', { runId: planned.id });
  const { run: paused } = await waitForIdle(service);
  assert.match(paused.error, /cuota/);
  assert.equal(paused.steps[2].status, 'completed');
  assert.deepEqual(paused.resume.changes.files, [{ path: 'listar.js', kind: 'added' }]);
  service.resume('c', { runId: paused.id, reviewedChanges: true, reviewId: paused.resume.reviewId });
  const { run: finished } = await waitForIdle(service);
  assert.equal(finished.status, 'completed');
  assert.deepEqual(called, ['intake', 'planner', 'architect', 'Crear', 'Listar', 'Listar', 'code-reviewer']);
});

test('records partial changes and preserves the original reason a writable step failed', async () => {
  const initial = { files: new Map([['report.js', 'old']]), complete: true };
  const edited = { files: new Map([['report.js', 'new']]), complete: true };
  for (const captureFails of [false, true]) {
    let modified = false;
    const { service } = setup({
      async execute({ step }) {
        if (step.agent === 'tdd-guide') {
          modified = true;
          throw new Error('El modelo se desconectó durante la implementación.');
        }
        return { verified: true, text: 'Resultado de ' + step.agent };
      },
    }, () => {
      if (modified && captureFails) throw new Error('No se pudo inspeccionar el archivo.');
      return modified ? edited : initial;
    });
    service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
    const planned = await waitForIdle(service);
    service.approve('c', { runId: planned.run.id });
    const blocked = await waitForIdle(service);
    assert.equal(blocked.run.status, 'blocked');
    assert.equal(blocked.run.error, 'El modelo se desconectó durante la implementación.');
    if (!captureFails) {
      assert.deepEqual(blocked.run.changes.files, [{ path: 'report.js', kind: 'modified' }]);
    }
  }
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

test('restarts interrupted planning from its first unfinished step without approving execution', async () => {
  const { service, runtime, store, calls } = setup();
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  await waitForIdle(service);
  const saved = store.getConversation();
  store.saveConversation({
    ...saved, busy: true, run: {
      ...saved.run, status: 'planning',
      steps: saved.run.steps.map(step => step.agent === 'planner' ? { ...step, status: 'running' } : step),
    },
  });
  calls.length = 0;
  const restarted = createWorkspaceService({ store, runtime });
  const interrupted = restarted.getConversation('c').conversation;
  assert.deepEqual(interrupted.run.resume, { requiresReview: false });
  restarted.resume('c', { runId: saved.run.id });
  const resumed = await waitForIdle(restarted);
  assert.equal(resumed.run.status, 'awaiting_approval');
  assert.deepEqual(calls, [['execute', 'planner']]);
  assert.equal(resumed.run.steps[2].status, 'queued');
});

test('reports partial writes after a restart and resumes only after review from the approved milestone', async () => {
  const before = { files: new Map([['report.js', 'old']]), complete: true };
  let workspace = before;
  let started;
  const beganWriting = new Promise(resolve => { started = resolve; });
  const capture = () => workspace;
  const { service, store, runtime, calls } = setup({
    async execute({ step, run }) {
      calls.push(['execute', step.agent]);
      if (step.agent === 'tdd-guide' && !run.resumedStep) {
        workspace = { files: new Map([['report.js', 'partial']]), complete: true };
        started();
        return new Promise(() => {});
      }
      if (step.agent === 'tdd-guide') {
        assert.equal(run.resumedStep, step.id);
        assert.deepEqual(run.changes.files, [{ path: 'report.js', kind: 'modified' }]);
        workspace = { files: new Map([['report.js', 'verified']]), complete: true };
      }
      return { verified: true, text: 'Evidencia para ' + step.agent };
    },
  }, capture);
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const planned = await waitForIdle(service);
  service.approve('c', { runId: planned.run.id });
  await beganWriting;
  const saved = store.getConversation();
  assert.deepEqual(saved.run.writeBaseline.files, [['report.js', 'old']]);
  // Simulate a dead process without blocking the in-memory fake agent above.
  store.saveConversation({ ...saved, owner: null });
  calls.length = 0;
  const restarted = createWorkspaceService({ store, runtime, capture });
  const interrupted = restarted.getConversation('c').conversation;
  assert.equal(interrupted.run.status, 'blocked');
  assert.equal(interrupted.run.resume.requiresReview, true);
  assert.deepEqual(interrupted.run.changes.files, [{ path: 'report.js', kind: 'modified' }]);
  assert.equal(interrupted.run.writeBaseline, undefined);
  assert.throws(() => restarted.resume('c', { runId: interrupted.run.id }), { statusCode: 409 });
  const approval = { runId: interrupted.run.id, reviewedChanges: true, reviewId: interrupted.run.resume.reviewId };
  workspace = { files: new Map([['report.js', 'user changed partial again']]), complete: true };
  assert.throws(() => restarted.resume('c', approval), { statusCode: 409 });
  const updated = restarted.getConversation('c').conversation.run.resume.reviewId;
  assert.notEqual(updated, approval.reviewId);
  assert.throws(() => restarted.resume('c', approval), { statusCode: 409 });
  restarted.resume('c', { ...approval, reviewId: updated });
  const resumed = await waitForIdle(restarted);
  assert.equal(resumed.run.status, 'completed');
  assert.equal(resumed.run.approvedAt, saved.run.approvedAt);
  assert.equal(resumed.run.writeBaseline, undefined);
  assert.deepEqual(resumed.run.changes.files, [{ path: 'report.js', kind: 'modified' }]);
  assert.deepEqual(calls, [['execute', 'tdd-guide'], ['execute', 'code-reviewer'], ['execute', 'react-reviewer']]);
});

test('a resumed write requires an inspectable workspace even when manually acknowledged', () => {
  const unavailable = () => { throw new Error('workspace unavailable'); };
  const incomplete = () => ({ files: new Map([['report.js', 'partial']]), complete: false });
  for (const capture of [unavailable, incomplete]) {
    const { service, store } = setup({}, capture);
    store.saveConversation({
      ...store.getConversation(), busy: true, run: {
        id: 'write', status: 'running', approvedAt: '2026-12-09T10:00:00Z', events: [],
        steps: [{ id: '1', status: 'running', agent: 'tdd-guide', events: [] }],
        writeBaseline: { stepId: '1', files: [['report.js', 'original']], complete: true },
      },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const { run } = service.getConversation('c').conversation;
      assert.equal(run.changes.complete, false);
      assert.throws(() => service.resume('c', {
        runId: run.id, reviewedChanges: true, reviewId: run.resume.reviewId,
      }), { statusCode: 409 });
      assert.equal(store.getConversation().run.steps[0].status, 'blocked');
    }
  }
});

test('an interrupted review cannot resume when files no longer match the last verified write', async () => {
  let workspace = { files: new Map([['report.js', 'verified']]), complete: true };
  const capture = () => workspace;
  const { service, store, runtime } = setup({}, capture);
  service.postMessage('c', { kind: 'plan', text: 'Agregar CSV' });
  const plan = await waitForIdle(service);
  service.approve('c', { runId: plan.run.id });
  await waitForIdle(service);
  const saved = store.getConversation();
  assert.ok(saved.run.writeVerificationFingerprint);
  store.saveConversation({
    ...saved, busy: true, run: {
      ...saved.run, status: 'running',
      steps: saved.run.steps.map(step => step.agent === 'code-reviewer' ? { ...step, status: 'running' } : step),
    },
  });
  const restarted = createWorkspaceService({ store, runtime, capture });
  assert.deepEqual(restarted.getConversation('c').conversation.run.resume, { requiresReview: false });
  workspace = { files: new Map([['report.js', 'changed externally']]), complete: true };
  assert.throws(() => restarted.resume('c', { runId: plan.run.id }), { statusCode: 409 });
  const blocked = restarted.getConversation('c').conversation.run;
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.resume, undefined);
  assert.match(blocked.error, /plan nuevo/);
});

test('reopens disk-backed project memory in a new chat and resumes interrupted work without replay', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-project-recovery-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const dataDir = path.join(folder, 'data');
  const target = path.join(folder, 'project');
  fs.mkdirSync(target);
  const file = path.join(target, 'report.js');
  fs.writeFileSync(file, 'original');
  const store = createStore({ dataDir });
  const { project, conversation } = store.createProject({ name: 'Hackatón', mode: 'existing', target });
  const plannedAgents = [];
  let started;
  const beganWriting = new Promise(resolve => { started = resolve; });
  const { runtime } = setup({
    async execute({ step, run }) {
      plannedAgents.push(step.agent);
      if (step.agent === 'tdd-guide') {
        if (!run.resumedStep) {
          fs.writeFileSync(file, 'parcial');
          started();
          return new Promise(() => {});
        }
        assert.equal(fs.readFileSync(file, 'utf8'), 'parcial');
        fs.writeFileSync(file, 'verificado');
      }
      return { verified: true, text: 'Evidencia para ' + step.agent };
    },
    async chat({ project: context }) {
      assert.equal(context.continuity.brief.objective, 'Exportar reportes en la demo');
      assert.equal(context.continuity.checkpoint.runId, proposed.run.id);
      assert.equal(context.continuity.checkpoint.next.agent, 'tdd-guide');
      return 'Seguimos desde la edición interrumpida';
    },
  });
  const first = createWorkspaceService({ store, runtime });
  first.saveProjectBrief(project.id, { objective: 'Exportar reportes en la demo', decisions: ['CSV'] });
  first.postMessage(conversation.id, { kind: 'plan', text: 'Agregar CSV' });
  const proposed = await waitForIdle(first, conversation.id);
  first.approve(conversation.id, { runId: proposed.run.id });
  await beganWriting;
  store.saveConversation({ ...store.getConversation(conversation.id), owner: null });

  const restarted = createWorkspaceService({ store: createStore({ dataDir }), runtime });
  const interrupted = restarted.getConversation(conversation.id).conversation.run;
  const newChat = restarted.createConversation(project.id, { title: 'Segunda sesión' });
  restarted.postMessage(newChat.id, { kind: 'chat', text: '¿Qué sigue?' });
  const reply = await waitForIdle(restarted, newChat.id);
  assert.equal(reply.messages.at(-1).text, 'Seguimos desde la edición interrumpida');
  assert.deepEqual(interrupted.changes.files, [{ path: 'report.js', kind: 'modified' }]);
  plannedAgents.length = 0;
  restarted.resume(conversation.id, { runId: interrupted.id, reviewedChanges: true, reviewId: interrupted.resume.reviewId });
  const finished = await waitForIdle(restarted, conversation.id);
  assert.equal(finished.run.status, 'completed');
  assert.deepEqual(plannedAgents, ['tdd-guide', 'code-reviewer', 'react-reviewer']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'verificado');
});
