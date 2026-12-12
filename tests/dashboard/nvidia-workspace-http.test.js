'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');
const { createDashboardServer } = require('../../scripts/dashboard-web.js');

const objective = 'Recuperar una edición interrumpida';
const filename = 'suma.cjs';
const partial = '// Trabajo parcial\n';
const finished = 'module.exports = (a, b) => a + b;\n';
const marker = 'nvidia-workspace-fixture';
const testFilename = 'suma.test.cjs';
const sumTests = `
const assert = require('node:assert/strict');
const test = require('node:test');
const sum = require('./suma.cjs');
test('adds positive integers', () => assert.equal(sum(2, 3), 5));
test('adds negative integers', () => assert.equal(sum(-2, 2), 0));
`;

function providerReply(payload, tool, args = {}) {
  const message = { role: 'assistant', content: tool ? null : JSON.stringify(payload) };
  if (tool) message.tool_calls = [{ id: `call_${tool}_${(args.path || '').replace(/\W/g, '_')}`, type: 'function',
    function: { name: tool, arguments: JSON.stringify(args) } }];
  return Response.json({ choices: [{ message, finish_reason: tool ? 'tool_calls' : 'stop' }] });
}

function isolatedTurn(phase, results) {
  if (!results.length) {
    return phase === 'isolated-initial'
      ? providerReply(null, 'write_file', { path: filename, content: partial })
      : providerReply(null, 'read_file', { path: filename });
  }
  const latest = JSON.parse(results.at(-1).content);
  if (!latest.ok) return providerReply({
    text: `Falló la herramienta de prueba: ${latest.output || latest.error}`,
    verified: false, evidence: [],
  });
  if (phase === 'isolated-initial') {
    process.send({ kind: 'wrote' });
    return new Promise(() => {});
  }
  if (results.length === 1) {
    assert.equal(latest.content, partial);
    return providerReply(null, 'write_file', { path: filename, content: finished, expectedSha256: latest.sha256 });
  }
  if (results.length === 2) return providerReply(null, 'write_file', { path: testFilename, content: sumTests });
  if (results.length === 3) return providerReply(null, 'run_node_tests', { paths: [testFilename] });
  assert.equal(latest.exitCode, 0);
  assert.match(latest.output, /^# tests 2\s*$/m);
  assert.match(latest.output, /^# pass 2\s*$/m);
  return providerReply({ text: 'Implementación verificada', verified: true, evidence: ['Pasaron las dos pruebas'] });
}

function fixtureFetch(phase) {
  return async (url, request) => {
    assert.equal(String(url), 'https://integrate.api.nvidia.com/v1/chat/completions');
    assert.equal(new Headers(request.headers).get('authorization'), 'Bearer fake-nvidia-key');
    const { messages, tools } = JSON.parse(request.body);
    const instructions = messages.find(message => message.role === 'system').content;
    if (instructions.includes('elige revisores ECC')) {
      assert.ok(!phase.endsWith('resume'));
      return providerReply({ operation: null, architecture: false, reviewers: [], security: false,
        summary: objective, criteria: ['Sumar dos números'], assignments: [],
        slices: [{ title: 'Sumar', criteria: ['Sumar dos números'] }] });
    }

    const writing = instructions.includes('Representa al agente ECC tdd-guide');
    const writeTool = phase.startsWith('isolated-') ? 'write_file' : 'write_demo';
    assert.equal(tools?.some(tool => tool.function.name === writeTool) ?? false, writing);
    if (writing) {
      const results = messages.filter(message => message.role === 'tool');
      if (phase.startsWith('isolated-')) return isolatedTurn(phase, results);
      if (!results.length) return providerReply(null, 'write_demo');
      if (phase === 'initial') return new Promise(() => {});
      assert.match(instructions, /retoma una edición interrumpida/);
      if (results.length === 1) return providerReply(null, 'test_demo');
    }

    return providerReply({ text: writing ? 'Implementación verificada' : 'Revisión terminada',
      verified: true, evidence: ['Comprobación de la suma'] });
  };
}

function fixtureTools(phase) {
  return ({ project, writable, onEvent }) => {
    let wrote = false;
    let tested = false;
    return {
      definitions: writable ? ['write_demo', 'test_demo'].map(name => ({ type: 'function', function: {
        name, description: 'Operación del proyecto de prueba', parameters: {
          type: 'object', properties: {}, additionalProperties: false,
        },
      } })) : [],
      async run(name) {
        assert.ok(writable);
        const file = path.join(project.target, filename);
        if (name === 'write_demo') {
          if (phase === 'initial') await writeFile(file, partial, { flag: 'wx' });
          else {
            assert.equal(await readFile(file, 'utf8'), partial);
            await writeFile(file, finished);
          }
          wrote = true;
          process.send({ kind: 'wrote' });
          return { written: true };
        }
        assert.equal(name, 'test_demo');
        assert.ok(wrote);
        assert.equal(await readFile(file, 'utf8'), finished);
        tested = true;
        onEvent({ kind: 'test', text: 'Prueba de suma verificada' });
        return { exitCode: 0 };
      },
      verificationSucceeded: () => tested,
      toolActivity: () => wrote || tested,
    };
  };
}

function startFixture(dataDir, phase) {
  const workspaceRuntime = createRuntime({
    binary: '/does-not-exist/codex', modelMode: 'nvidia-direct', nvidiaApiKey: 'fake-nvidia-key',
    nvidiaFetch: fixtureFetch(phase), nvidiaTools: phase.startsWith('isolated-') ? undefined : fixtureTools(phase),
    nvidiaWorkspaceRoot: dataDir,
  });
  const server = createDashboardServer({ workspaceDataDir: dataDir, workspaceRuntime });
  server.listen(0, '127.0.0.1', () => process.send({ kind: 'ready', port: server.address().port }));
}

function childMessage(child, kind) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      clearTimeout(timeout);
    };
    const onMessage = message => {
      if (message.kind !== kind) return;
      cleanup();
      resolve(message);
    };
    const onError = error => { cleanup(); reject(error); };
    const onExit = (code, signal) => onError(new Error(`El servidor terminó (${code ?? signal})`));
    const timeout = setTimeout(() => onError(new Error(`No se recibió el evento ${kind}`)), 6000);
    child.on('message', onMessage).once('error', onError).once('exit', onExit);
  });
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

function http(port) {
  const origin = `http://127.0.0.1:${port}`;
  return async (route, status, body) => {
    const response = await fetch(origin + route, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
    });
    const data = route === '/' ? await response.text() : await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
}

async function waitForIdle(request, route, expected) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const { conversation } = await request(route, 200);
    if (!conversation.busy) {
      assert.equal(conversation.run.status, expected, JSON.stringify(conversation.run));
      return conversation.run;
    }
    await sleep(20);
  }
  assert.fail(`La ejecución no llegó a ${expected}`);
}

async function setup(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ecc-nvidia-workspace-'));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(stop));
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    dataDir,
    async launch(phase) {
      const child = fork(__filename, ['3456', marker, dataDir, phase], { execArgv: [] });
      children.push(child);
      return { child, request: http((await childMessage(child, 'ready')).port) };
    },
  };
}

if (process.argv[3] === marker) {
  startFixture(process.argv[4], process.argv[5]);
} else {
  test('NVIDIA directo crea, aprueba y reanuda la misma tarea después de terminar el servidor', async t => {
    const { dataDir, launch } = await setup(t);
    assert.equal(createRuntime({ binary: '/does-not-exist/codex', modelMode: 'nvidia-direct',
      nvidiaApiKey: 'fake-nvidia-key', nvidiaWorkspaceRoot: dataDir }).status().available, true);
    const first = await launch('initial');
    assert.match(await first.request('/', 200), /workspace-assets\/app\.js/);
    assert.match((await first.request('/api/workspace', 200)).runtime.detail, /NVIDIA directo/);
    const { project, conversation } = await first.request('/api/workspace/projects', 201, {
      name: 'Prueba de NVIDIA directo', mode: 'greenfield',
    });
    await first.request(`/api/workspace/projects/${project.id}/brief`, 200, { objective });
    const route = `/api/workspace/conversations/${conversation.id}`;
    await first.request(route + '/messages', 202, { kind: 'plan', text: 'Crear una función que sume.' });
    const planned = await waitForIdle(first.request, route, 'awaiting_approval');
    assert.deepEqual(await readdir(project.target), []);
    await Promise.all([
      childMessage(first.child, 'wrote'),
      first.request(route + '/approve', 202, { runId: planned.id }),
    ]);
    assert.equal(await readFile(path.join(project.target, filename), 'utf8'), partial);
    await stop(first.child);

    const second = await launch('resume');
    const reopened = await second.request(route, 200);
    const interrupted = reopened.conversation.run;
    assert.equal(reopened.project.continuity.brief.objective, objective);
    assert.equal(interrupted.id, planned.id);
    assert.equal(interrupted.status, 'blocked');
    assert.deepEqual(interrupted.resume.changes.files, [{ path: filename, kind: 'added' }]);
    await second.request(route + '/resume', 409, { runId: planned.id });
    await second.request(route + '/resume', 202, {
      runId: planned.id, reviewedChanges: true, reviewId: interrupted.resume.reviewId,
    });
    const done = await waitForIdle(second.request, route, 'completed');
    assert.equal(done.id, planned.id);
    assert.equal(done.progress.percent, 100);
    assert.ok(done.usage.nvidia.requests >= 4);
    assert.ok(done.events.some(event => event.kind === 'resumed'));
    assert.ok(done.steps.every(step => step.modelProvider === 'nvidia'));
    assert.ok(done.steps.some(step => step.events.some(event => event.kind === 'test')));
    assert.deepEqual(done.steps.slice(0, 2).map(step => step.startedAt),
      planned.steps.slice(0, 2).map(step => step.startedAt));
    assert.equal(await readFile(path.join(project.target, filename), 'utf8'), finished);
  });

  test('NVIDIA directo retoma una edición y ejecuta dos pruebas Node con las herramientas aisladas reales', {
    skip: process.env.ECC_TEST_NVIDIA_SANDBOX !== '1',
  }, async t => {
    const { launch } = await setup(t);
    const first = await launch('isolated-initial');
    const { project, conversation } = await first.request('/api/workspace/projects', 201, {
      name: 'Prueba aislada de NVIDIA directo', mode: 'greenfield',
    });
    const route = `/api/workspace/conversations/${conversation.id}`;
    await first.request(route + '/messages', 202, { kind: 'plan', text: 'Crear y probar una suma.' });
    const planned = await waitForIdle(first.request, route, 'awaiting_approval');
    assert.deepEqual(await readdir(project.target), []);
    await Promise.all([
      childMessage(first.child, 'wrote'),
      first.request(route + '/approve', 202, { runId: planned.id }),
    ]);
    assert.equal(await readFile(path.join(project.target, filename), 'utf8'), partial);
    await stop(first.child);
    const { request } = await launch('isolated-resume');
    const { conversation: recovered } = await request(route, 200);
    assert.equal(recovered.run.status, 'blocked');
    assert.deepEqual(recovered.run.resume.changes.files, [{ path: filename, kind: 'added' }]);
    await request(route + '/resume', 202, {
      runId: planned.id, reviewedChanges: true, reviewId: recovered.run.resume.reviewId,
    });
    const completed = await waitForIdle(request, route, 'completed');
    assert.equal(completed.id, planned.id);
    assert.equal(await readFile(path.join(project.target, filename), 'utf8'), finished);
    assert.equal(await readFile(path.join(project.target, testFilename), 'utf8'), sumTests);
    assert.ok(completed.steps.find(step => step.agent === 'tdd-guide').events.some(event => event.kind === 'test'));
  });
}
