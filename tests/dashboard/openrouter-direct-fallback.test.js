'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');
const { createDashboardServer } = require('../../scripts/dashboard-web.js');

const fileName = 'sum.cjs';
const partial = '// Trabajo parcial\n';
const completed = 'module.exports = (a, b) => a + b;\n';
const openRouterModel = 'nvidia/nemotron-3.5-super-vl:free';
const quota = (message = 'Account quota exceeded') => Response.json({ error: { message } }, { status: 429 });

function reply(content, tool) {
  const message = { role: 'assistant', content: tool ? null : JSON.stringify(content) };
  if (tool) message.tool_calls = [{
    id: 'call_' + tool, type: 'function', function: { name: tool, arguments: '{}' },
  }];
  return Response.json({ choices: [{ message, finish_reason: tool ? 'tool_calls' : 'stop' }] });
}

function input(request) {
  const { messages, tools, model } = JSON.parse(request.body);
  const instructions = messages.find(message => message.role === 'system').content;
  const results = messages.filter(message => message.role === 'tool');
  return {
    intake: instructions.includes('elige revisores ECC'),
    writing: instructions.includes('Representa al agente ECC tdd-guide'),
    resume: instructions.includes('retoma una edición interrumpida'),
    results,
    toolNames: (tools || []).map(tool => tool.function.name),
    model,
  };
}

function successfulReply(turn) {
  if (turn.intake) {
    return reply({ operation: null, architecture: false, reviewers: [], security: false,
      summary: 'Una función de suma', criteria: ['Sumar dos números'], assignments: [],
      slices: [{ title: 'Sumar', criteria: ['Sumar dos números'] }] });
  }
  if (turn.writing && !turn.results.length) return reply(null, 'write_demo');
  if (turn.writing && turn.results.length === 1) return reply(null, 'test_demo');
  return reply({ text: 'Se verificó el resultado', verified: true, evidence: ['Caso de suma'] });
}

function fixtureTools(phase) {
  return ({ project, writable, onEvent }) => {
    let wrote = false;
    let verified = false;
    return {
      definitions: writable ? ['write_demo', 'test_demo'].map(name => ({
        type: 'function', function: { name, description: 'Operación del proyecto de prueba', parameters: {
          type: 'object', properties: {}, additionalProperties: false,
        } },
      })) : [],
      async run(name) {
        assert.equal(writable, true);
        const file = path.join(project.target, fileName);
        if (name === 'write_demo') {
          if (phase() === 'resume') {
            assert.equal(await readFile(file, 'utf8'), partial);
            await writeFile(file, completed);
          } else {
            await writeFile(file, phase() === 'partial' ? partial : completed, { flag: 'wx' });
          }
          wrote = true;
          return { ok: true };
        }
        assert.equal(name, 'test_demo');
        assert.equal(wrote, true);
        assert.equal(await readFile(file, 'utf8'), completed);
        verified = true;
        onEvent({ kind: 'test', text: 'Prueba de suma verificada' });
        return { exitCode: 0 };
      },
      verificationSucceeded: () => verified,
      toolActivity: () => wrote || verified,
    };
  };
}

async function dashboard(t, initialPhase) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ecc-openrouter-fallback-'));
  const visits = { nvidia: [], openrouter: [] };
  let phase = initialPhase;
  const runtime = createRuntime({
    binary: '/does-not-exist/codex',
    spawn() { assert.fail('Direct fallback must not launch Codex'); },
    modelMode: 'nvidia-direct',
    nvidiaApiKey: 'test-nvidia-key',
    openRouterApiKey: 'test-openrouter-key',
    nvidiaWorkspaceRoot: dir,
    nvidiaTools: fixtureTools(() => phase),
    async nvidiaFetch(url, request) {
      assert.equal(String(url), 'https://integrate.api.nvidia.com/v1/chat/completions');
      assert.equal(new Headers(request.headers).get('authorization'), 'Bearer test-nvidia-key');
      const turn = input(request);
      visits.nvidia.push(turn);
      if (phase === 'quota') return quota('Too many requests');
      if (phase === 'resume' || (turn.writing && turn.results.length)) return quota();
      return successfulReply(turn);
    },
    async openRouterFetch(url, request) {
      assert.equal(String(url), 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(new Headers(request.headers).get('authorization'), 'Bearer test-openrouter-key');
      const turn = input(request);
      assert.equal(turn.model, openRouterModel);
      assert.equal(turn.toolNames.includes('write_demo'), turn.writing);
      if (phase === 'resume' && turn.writing) assert.equal(turn.resume, true);
      visits.openrouter.push(turn);
      return successfulReply(turn);
    },
  });
  const server = createDashboardServer({ workspaceDataDir: dir, workspaceRuntime: runtime });
  t.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(route, expected, body) {
    const response = await fetch(origin + '/api/workspace' + route, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(response.status, expected, JSON.stringify(payload));
    return payload;
  }
  async function settle(route, expected) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { conversation } = await request(route, 200);
      if (!conversation.busy) {
        assert.equal(conversation.run.status, expected, JSON.stringify(conversation.run));
        return conversation.run;
      }
      await sleep(30);
    }
    assert.fail('El dashboard no terminó el turno');
  }
  const { runtime: status } = await request('', 200);
  assert.equal(status.available, true);
  const { project, conversation } = await request('/projects', 201, {
    mode: 'greenfield', name: 'Respaldo de OpenRouter',
  });
  const route = '/conversations/' + conversation.id;
  await request(route + '/messages', 202, { kind: 'plan', text: 'Crear una función de suma.' });
  const planned = await settle(route, 'awaiting_approval');
  assert.deepEqual(await readdir(project.target), []);
  return { request, settle, route, planned, project, visits, allowResume() { phase = 'resume'; } };
}

test('el dashboard termina el mismo plan por OpenRouter si NVIDIA agota su cuota', async t => {
  const app = await dashboard(t, 'quota');
  assert.ok(app.planned.intakeUsage.nvidia.failed >= 1);
  assert.ok(app.planned.intakeUsage.openrouter.requests >= 1);
  assert.ok(app.planned.events.some(event => event.kind === 'model-fallback' && event.text.includes('OpenRouter')));
  await app.request(app.route + '/approve', 202, { runId: app.planned.id });
  const done = await app.settle(app.route, 'completed');
  assert.equal(done.id, app.planned.id);
  assert.equal(done.progress.percent, 100);
  assert.ok(done.usage.nvidia.failed >= 1);
  assert.ok(done.usage.openrouter.requests >= 1);
  assert.ok(done.steps.every(step => step.modelProvider === 'openrouter'));
  assert.ok(app.visits.openrouter.some(turn => turn.writing && turn.results.length));
  assert.equal(await readFile(path.join(app.project.target, fileName), 'utf8'), completed);
});

test('una cuota agotada después de escribir exige revisar antes de cambiar a OpenRouter', async t => {
  const app = await dashboard(t, 'partial');
  await app.request(app.route + '/approve', 202, { runId: app.planned.id });
  const blocked = await app.settle(app.route, 'blocked');
  assert.equal(app.visits.openrouter.length, 0);
  assert.equal(blocked.resume.requiresReview, true);
  assert.deepEqual(blocked.resume.changes.files, [{ path: fileName, kind: 'added' }]);
  assert.equal(await readFile(path.join(app.project.target, fileName), 'utf8'), partial);
  await app.request(app.route + '/resume', 409, { runId: app.planned.id });

  app.allowResume();
  await app.request(app.route + '/resume', 202, {
    runId: app.planned.id, reviewedChanges: true, reviewId: blocked.resume.reviewId,
  });
  const done = await app.settle(app.route, 'completed');
  assert.equal(done.id, app.planned.id);
  const writeStep = done.steps.find(step => step.agent === 'tdd-guide');
  assert.equal(writeStep.plannedProvider, 'nvidia');
  assert.equal(writeStep.modelProvider, 'openrouter');
  assert.ok(done.events.some(event => event.kind === 'resumed'));
  assert.ok(app.visits.openrouter.some(turn => turn.writing && turn.resume));
  assert.equal(await readFile(path.join(app.project.target, fileName), 'utf8'), completed);
});
