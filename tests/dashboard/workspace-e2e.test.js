'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { createDashboardServer } = require('../../scripts/dashboard-web.js');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('E2E: dashboard serves workspace + catalog and completes a local/Colab vision chat turn end-to-end', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ecc-e2e-workspace-'));
  const receivedBodies = [];

  const runtime = createRuntime({
    binary: '/nonexistent/codex',
    modelMode: 'nvidia-direct',
    nvidiaApiKey: '',
    openRouterApiKey: '',
    localModelUrl: 'http://127.0.0.1:8000/v1',
    localModel: 'Qwen/Qwen2.5-VL-7B-Instruct-AWQ',
    localPriority: 'primary',
    nvidiaWorkspaceRoot: dir,
    nvidiaSandboxAvailable: () => true,
    localFetch: async (url, req) => {
      assert.equal(String(url), 'http://127.0.0.1:8000/v1/chat/completions');
      const body = JSON.parse(req.body);
      receivedBodies.push(body);
      return Response.json({
        choices: [{
          message: { role: 'assistant', content: JSON.stringify({ text: 'Imagen analizada correctamente.' }) },
          finish_reason: 'stop',
        }],
      });
    },
  });

  const server = createDashboardServer({ workspaceDataDir: dir, workspaceRuntime: runtime });
  t.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  // 1. Verify main workspace HTML and /catalog route
  const homeRes = await fetch(origin + '/');
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, /id="new-project"/);
  assert.match(homeHtml, /id="chat-toggle"/);
  assert.match(homeHtml, /id="chat-files"/);
  assert.match(homeHtml, /href="\/catalog"/);

  const catalogRes = await fetch(origin + '/catalog');
  assert.equal(catalogRes.status, 200);
  assert.match(await catalogRes.text(), /ECC Capabilities/);

  // 2. Verify runtime readiness reports Colab/Local available
  const listRes = await fetch(origin + '/api/workspace');
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.runtime.available, true);
  assert.equal(listed.runtime.provider, 'Colab/Local');

  // 3. Create project via API
  const createRes = await fetch(origin + '/api/workspace/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ name: 'Hackathon Vision Demo', mode: 'greenfield' }),
  });
  assert.equal(createRes.status, 201);
  const { conversation } = await createRes.json();

  // 4. Send a chat message with an attached PNG image
  const msgRes = await fetch(origin + '/api/workspace/conversations/' + conversation.id + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({
      kind: 'chat',
      text: '¿Qué ves en la captura?',
      files: [{ path: 'captura.png', content: TINY_PNG_BASE64 }],
    }),
  });
  assert.equal(msgRes.status, 202);

  // 5. Poll until the chat turn finishes
  let finalConv;
  for (let i = 0; i < 60; i++) {
    const poll = await fetch(origin + '/api/workspace/conversations/' + conversation.id);
    const data = await poll.json();
    if (!data.conversation.busy) {
      finalConv = data.conversation;
      break;
    }
    await sleep(25);
  }
  assert.ok(finalConv, 'Conversation did not settle in time');
  assert.ok(finalConv.messages.some(m => m.role === 'assistant' && m.text.includes('Imagen analizada correctamente')));

  // 6. Confirm the local OpenAI-compatible server received the base64 image_url
  assert.equal(receivedBodies.length, 1);
  const userContent = receivedBodies[0].messages[1].content;
  assert.ok(Array.isArray(userContent), 'Expected multimodal content array');
  assert.equal(userContent[1].type, 'image_url');
  assert.equal(userContent[1].image_url.url, 'data:image/png;base64,' + TINY_PNG_BASE64);
});
