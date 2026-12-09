'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createDashboardServer } = require('../../scripts/dashboard-web.js');

test('serves the workspace and persists a project, plan, approval and chat', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ecc-workspace-http-'));
  const calls = [];
  const workspaceRuntime = {
    status: () => ({ available: true, detail: 'Fixture runtime' }),
    intake: async () => ({ summary: 'Plan verificable', criteria: ['Prueba pasa'] }),
    execute: async ({ step, onEvent, project, run }) => {
      calls.push(step.agent);
      if (step.agent === 'tdd-guide') await writeFile(path.join(project.target, 'report.cjs'), 'module.exports = [];\n');
      if (step.agent === 'code-reviewer') {
        assert.deepEqual(run.changes.files, [{ path: 'report.cjs', kind: 'added' }]);
      }
      onEvent({ kind: 'test', text: 'Prueba completa' });
      return { verified: true, text: 'Se verificó el resultado.' };
    },
    chat: async () => 'Respuesta de contexto.',
  };
  const server = createDashboardServer({ workspaceDataDir: dataDir, workspaceRuntime });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = route => fetch(origin + route);
  const post = (route, body, headers = {}) => fetch(origin + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
    body: JSON.stringify(body),
  });

  const page = await request('/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /workspace-assets\/app\.js/);
  const head = await fetch(origin + '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.match((await request('/workspace-assets/app.js')).headers.get('content-type'), /javascript/);
  for (const asset of ['jade-slash.webp', 'katana-desenfundada.webp', 'katana-en-vaina.webp', 'guarda-katana.webp']) {
    const illustration = await request('/workspace-assets/' + asset);
    assert.equal(illustration.status, 200, asset);
    assert.equal(illustration.headers.get('content-type'), 'image/webp', asset);
    assert.equal(Buffer.from(await illustration.arrayBuffer()).toString('ascii', 8, 12), 'WEBP', asset);
  }
  assert.equal((await request('/workspace-assets/private.js')).status, 404);
  assert.match(await (await request('/catalog')).text(), /ECC Capabilities/);
  assert.equal((await request('/api/workspace/unknown')).status, 404);
  assert.equal((await post('/api/workspace/projects', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/workspace/projects', {}, { Origin: 'http://127.0.0.1:12345' })).status, 403);
  assert.equal((await post('/api/workspace/projects', [])).status, 400);
  assert.equal((await fetch(origin + '/api/workspace/projects', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  })).status, 400);
  assert.equal((await post('/api/workspace/projects', { text: 'x'.repeat(18 * 1024 * 1024) })).status, 413);
  const created = await post('/api/workspace/projects', {
    name: 'Prueba web', mode: 'greenfield',
    files: [{ path: 'brief.md', content: Buffer.from('Plan del proyecto').toString('base64') }],
  });
  assert.equal(created.status, 201);
  const { project, conversation } = await created.json();
  const route = '/api/workspace/conversations/' + conversation.id;
  const projectRoute = '/api/workspace/projects/' + project.id;
  assert.equal((await (await request('/api/workspace')).json()).projects[0].id, project.id);
  assert.ok(JSON.stringify(conversation).includes('brief.md'));
  assert.ok(!JSON.stringify(conversation).includes('absolutePath'));
  assert.equal((await post(projectRoute + '/brief', { objective: 'Entregar una agenda demostrable',
    demo: 'Crear un evento', decisions: ['Usar SQLite'], mustHave: ['Crear evento'] })).status, 200);

  const waitForIdle = async () => {
    for (let attempt = 0; attempt < 60; attempt++) {
      const value = (await (await request(route)).json()).conversation;
      if (!value.busy) return value;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('Workspace did not become idle');
  };
  assert.equal((await post(route + '/messages', { kind: 'plan', text: 'Construir una agenda' })).status, 202);
  const planned = await waitForIdle();
  assert.equal(planned.run.status, 'awaiting_approval');
  assert.deepEqual(calls, ['planner', 'architect']);
  assert.equal((await post(route + '/approve', { runId: planned.run.id })).status, 202);
  const finished = await waitForIdle();
  assert.equal(finished.run.progress.percent, 100);
  assert.equal((await post(route + '/resume', { runId: planned.run.id })).status, 409);
  assert.deepEqual(finished.run.changes.files, [{ path: 'report.cjs', kind: 'added' }]);
  assert.equal(calls.length, 4);
  assert.ok(finished.run.steps[0].events.some(event => event.kind === 'test'));
  assert.equal((await post(route + '/messages', { kind: 'chat', text: '¿Qué cambió?' })).status, 202);
  assert.equal((await waitForIdle()).messages.at(-1).text, 'Respuesta de contexto.');
  const secondConversation = await post(projectRoute + '/conversations', { title: 'Seguimiento' });
  assert.equal(secondConversation.status, 201);
  const next = (await secondConversation.json()).conversation;
  assert.equal(next.title, 'Seguimiento');
  const reopened = await (await request('/api/workspace/conversations/' + next.id)).json();
  assert.equal(reopened.project.continuity.brief.objective, 'Entregar una agenda demostrable');
  assert.equal(reopened.project.continuity.checkpoint.status, 'completed');
  const replica = await (await post('/api/workspace/projects', { name: 'Copia', mode: 'greenfield' })).json();
  const backup = await (await request(projectRoute + '/export')).json();
  assert.equal(backup.version, 1);
  assert.ok(!JSON.stringify(backup).includes(dataDir));
  assert.equal((await post('/api/workspace/projects/' + replica.project.id + '/import', backup)).status, 200);
  assert.equal((await post(projectRoute + '/import', backup)).status, 409);
});
