'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLocalOpenAITurn, createNvidiaTurn } = require('../../scripts/dashboard/nvidia-direct.cjs');
const { createRuntime } = require('../../scripts/dashboard/runtime.cjs');

const outputSchema = {
  type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string' } },
};

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function okReply(text = 'listo') {
  return Response.json({
    choices: [{ message: { role: 'assistant', content: JSON.stringify({ text }) }, finish_reason: 'stop' }],
  });
}

function stepOkReply(text = 'verificado') {
  return Response.json({
    choices: [{
      message: {
        role: 'assistant',
        content: JSON.stringify({ text, verified: true, evidence: ['Evidencia concreta'] }),
      },
      finish_reason: 'stop',
    }],
  });
}

function failStatus(status = 503) {
  return Response.json({ error: { message: 'unavailable' } }, { status });
}

test('createLocalOpenAITurn calls loopback OpenAI-compatible endpoint without requiring an API key', async () => {
  const requests = [];
  const events = [];
  const turn = createLocalOpenAITurn({
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'Qwen/Qwen3-30B-A3B',
    fetchImpl: async (url, req) => {
      requests.push({ url, headers: new Headers(req.headers), body: JSON.parse(req.body) });
      return okReply('Respuesta local');
    },
    createTools: () => ({
      definitions: [],
      run: async () => ({}),
      verificationSucceeded: () => false,
      toolActivity: () => false,
    }),
  });

  const outcome = await turn({
    project: { target: '/workspace/demo' },
    instructions: 'Responde.',
    context: '{"request":"hola"}',
    outputSchema,
    onEvent: event => events.push(event),
    timeoutMs: 5000,
  });

  assert.deepEqual(outcome.result, { text: 'Respuesta local' });
  assert.equal(requests[0].url, 'http://127.0.0.1:8000/v1/chat/completions');
  assert.equal(requests[0].headers.get('authorization'), null);
  assert.equal(requests[0].body.model, 'Qwen/Qwen3-30B-A3B');
  assert.equal(requests[0].body.reasoning_effort, undefined);
  assert.equal(requests[0].body.provider, undefined);
  assert.deepEqual(events, [{ kind: 'model-request', provider: 'local', phase: 'started' }]);
});

test('createLocalOpenAITurn rejects non-loopback URLs before sending any request', () => {
  for (const badUrl of ['https://evil.example/v1', 'http://192.168.1.50:8000/v1', 'http://127.0.0.1:8000/other']) {
    assert.throws(() => createLocalOpenAITurn({
      baseUrl: badUrl,
      model: 'Qwen/Qwen3-30B-A3B',
      createTools: () => ({ definitions: [], run: async () => ({}), verificationSucceeded: () => false, toolActivity: () => false }),
    }), /local/i);
  }
});

test('directTurn sends OpenAI multimodal image_url parts when images are provided', async () => {
  const requests = [];
  const turn = createNvidiaTurn({
    apiKey: 'nvapi-test',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    fetchImpl: async (url, req) => {
      requests.push(JSON.parse(req.body));
      return okReply('Veo un pixel');
    },
    createTools: () => ({
      definitions: [],
      run: async () => ({}),
      verificationSucceeded: () => false,
      toolActivity: () => false,
    }),
  });

  const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
  const outcome = await turn({
    project: { target: '/workspace/demo' },
    instructions: 'Describe la imagen.',
    context: '{"request":"¿Qué ves?"}',
    images: [{ path: 'vista.png', dataUrl }],
    outputSchema,
    timeoutMs: 5000,
  });

  assert.deepEqual(outcome.result, { text: 'Veo un pixel' });
  const userMessage = requests[0].messages[1];
  assert.equal(userMessage.role, 'user');
  assert.ok(Array.isArray(userMessage.content));
  assert.deepEqual(userMessage.content[0], { type: 'text', text: '{"request":"¿Qué ves?"}' });
  assert.deepEqual(userMessage.content[1], { type: 'image_url', image_url: { url: dataUrl } });
});

test('runtime allows Colab/local-only direct mode without NVIDIA_API_KEY and validates loopback URL', () => {
  const base = {
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex',
    nvidiaApiKey: '', openRouterApiKey: '',
    nvidiaWorkspaceRoot: os.tmpdir(), nvidiaSandboxAvailable: () => true,
  };

  const valid = createRuntime({
    ...base,
    localModelUrl: 'http://127.0.0.1:8000/v1',
    localModel: 'Qwen/Qwen3-30B-A3B',
  }).status();
  assert.equal(valid.available, true);
  assert.match(valid.detail, /Colab\/Local/);

  const invalid = createRuntime({
    ...base,
    localModelUrl: 'https://remote.example/v1',
    localModel: 'Qwen/Qwen3-30B-A3B',
  }).status();
  assert.equal(invalid.available, false);
  assert.match(invalid.detail, /local/i);
});

test('Opción A: localPriority primary tries Colab L4 first and falls back to NVIDIA/OpenRouter', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-local-primary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'projects', 'demo');
  fs.mkdirSync(target, { recursive: true });

  const calls = [];
  const runtime = createRuntime({
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex',
    nvidiaApiKey: 'k-nv', openRouterApiKey: '',
    localModelUrl: 'http://127.0.0.1:8000/v1',
    localModel: 'Qwen/Qwen3-30B-A3B',
    localPriority: 'primary',
    nvidiaWorkspaceRoot: root, nvidiaSandboxAvailable: () => true,
    localFetch: async () => { calls.push('local'); return failStatus(503); },
    nvidiaFetch: async () => { calls.push('nvidia'); return okReply('Respaldo NVIDIA'); },
  });

  const answer = await runtime.chat({
    project: { name: 'Demo', mode: 'existing', target },
    conversation: { messages: [] }, text: 'Hola',
  });
  assert.equal(answer, 'Respaldo NVIDIA');
  assert.deepEqual(calls, ['local', 'nvidia']);
});

test('Opción A: localPriority fallback tries NVIDIA first and falls back to Colab L4 on 429', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-local-fallback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'projects', 'demo');
  fs.mkdirSync(target, { recursive: true });

  const calls = [];
  const runtime = createRuntime({
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex',
    nvidiaApiKey: 'k-nv', openRouterApiKey: '',
    localModelUrl: 'http://127.0.0.1:8000/v1',
    localModel: 'Qwen/Qwen3-30B-A3B',
    localPriority: 'fallback',
    nvidiaWorkspaceRoot: root, nvidiaSandboxAvailable: () => true,
    nvidiaFetch: async () => { calls.push('nvidia'); return failStatus(429); },
    localFetch: async () => { calls.push('local'); return okReply('Respaldo Colab'); },
  });

  const answer = await runtime.chat({
    project: { name: 'Demo', mode: 'existing', target },
    conversation: { messages: [] }, text: 'Hola',
  });
  assert.equal(answer, 'Respaldo Colab');
  assert.deepEqual(calls, ['nvidia', 'local']);
});

test('strong Colab tier (A100) is tried first for specialized roles and falls back to L4 when offline', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-local-a100-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'projects', 'demo');
  fs.mkdirSync(target, { recursive: true });

  const calls = [];
  const runtime = createRuntime({
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex',
    nvidiaApiKey: '', openRouterApiKey: '',
    localModelUrl: 'http://127.0.0.1:8000/v1',
    localModel: 'Qwen/Qwen3-30B-A3B',
    localStrongModelUrl: 'http://127.0.0.1:8001/v1',
    localStrongModel: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    nvidiaWorkspaceRoot: root, nvidiaSandboxAvailable: () => true,
    localFetch: async url => {
      calls.push(String(url));
      if (String(url).includes(':8001/')) throw new Error('ECONNREFUSED');
      return stepOkReply('Resuelto con L4');
    },
  });

  const outcome = await runtime.execute({
    project: { name: 'Demo', mode: 'existing', target },
    conversation: { messages: [] },
    run: { status: 'planning', summary: 'Diseño', criteria: ['Criterio'], steps: [] },
    step: { id: 's1', agent: 'architect', title: 'Arquitectura', responsibility: 'Diseñar módulo' },
  });
  assert.equal(outcome.verified, true);
  assert.deepEqual(calls, [
    'http://127.0.0.1:8001/v1/chat/completions',
    'http://127.0.0.1:8000/v1/chat/completions',
  ]);
});

test('direct mode enables vision by sending managed image attachments as image_url and ignores external paths', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-vision-direct-'));
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-vision-ext-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  });
  const target = path.join(root, 'projects', 'demo');
  const attachDir = path.join(root, 'attachments', 'conv-1');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(attachDir, { recursive: true });

  const safeImage = path.join(attachDir, 'mockup.png');
  const unsafeImage = path.join(externalDir, 'secret.png');
  fs.writeFileSync(safeImage, TINY_PNG);
  fs.writeFileSync(unsafeImage, TINY_PNG);

  const payloads = [];
  const runtime = createRuntime({
    modelMode: 'nvidia-direct', binary: '/nonexistent/codex',
    nvidiaApiKey: '', openRouterApiKey: '',
    localModelUrl: 'http://127.0.0.1:8000/v1',
    localModel: 'Qwen/Qwen2.5-VL-7B-Instruct',
    nvidiaWorkspaceRoot: root, nvidiaSandboxAvailable: () => true,
    localFetch: async (_url, req) => {
      payloads.push(JSON.parse(req.body));
      return okReply('Mockup analizado');
    },
  });

  const answer = await runtime.chat({
    project: { name: 'Demo', mode: 'existing', target },
    conversation: {
      messages: [],
      attachments: [
        { path: 'mockup.png', absolutePath: safeImage },
        { path: 'secret.png', absolutePath: unsafeImage },
      ],
    },
    text: 'Analiza el diseño adjunto',
  });

  assert.equal(answer, 'Mockup analizado');
  const userContent = payloads[0].messages[1].content;
  assert.ok(Array.isArray(userContent));
  assert.equal(userContent.length, 2, 'Only the managed attachment should be included, not the external image');
  assert.equal(userContent[1].type, 'image_url');
  assert.equal(userContent[1].image_url.url, `data:image/png;base64,${TINY_PNG.toString('base64')}`);
});
