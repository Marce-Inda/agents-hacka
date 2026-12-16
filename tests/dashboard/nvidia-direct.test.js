'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createNvidiaTurn, createOpenRouterTurn } = require('../../scripts/dashboard/nvidia-direct.cjs');

const model = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const apiKey = 'nvapi-test-fixture-key';
const openRouterKey = 'fixture-openrouter-key';
const openRouterModel = 'nvidia/nemotron-3.5-super-vl:free';
const definition = {
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read a project file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  },
};
const outputSchema = {
  type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string' } },
};

function answer(content, toolCalls) {
  return Response.json({ choices: [{
    message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
    finish_reason: toolCalls ? 'tool_calls' : 'stop',
  }] });
}

function toolCall(args = '{"path":"README.md"}', name = 'read_file', id = 'tool-call-1') {
  return { id, type: 'function', function: { name, arguments: args } };
}

function setup(replies, options = {}, createTurn = createNvidiaTurn) {
  const requests = [];
  const events = [];
  const actions = [];
  const turn = createTurn({
    apiKey, model,
    fetchImpl: async (url, request) => {
      requests.push({ url, request, body: request.body === undefined ? null : JSON.parse(request.body) });
      const reply = replies.shift();
      assert.ok(reply, 'Unexpected model call');
      return typeof reply === 'function' ? reply(request) : reply;
    },
    createTools: config => ({
      definitions: [definition],
      run(name, args, signal) {
        actions.push({ name, args, signal, config });
        return { content: 'Project introduction' };
      },
      verificationSucceeded: () => actions.length > 0,
      toolActivity: () => actions.length > 0,
    }),
    ...options,
  });
  return {
    requests, events, actions,
    run: (overrides = {}) => turn({
      project: { target: '/workspace/project' },
      instructions: 'Revisa el proyecto.',
      context: '{"request":"Lee el contexto."}',
      outputSchema,
      onEvent: event => events.push(event),
      timeoutMs: 5000,
      ...overrides,
    }),
  };
}

test('calls NVIDIA directly with private credentials and returns observed tool verification', async () => {
  const { requests, events, actions, run } = setup([
    answer(null, [toolCall()]),
    answer('{"text":"Revisión lista"}'),
  ]);
  const result = await run({ writable: true });
  assert.deepEqual(result, { result: { text: 'Revisión lista' }, verificationSucceeded: true, toolActivity: true });
  assert.equal(requests[0].url, 'https://integrate.api.nvidia.com/v1/chat/completions');
  assert.equal(new Headers(requests[0].request.headers).get('authorization'), 'Bearer ' + apiKey);
  assert.equal(requests[0].request.redirect, 'error');
  assert.equal(requests[0].body.model, model);
  assert.deepEqual(requests[0].body.tools, [definition]);
  assert.equal(requests[0].body.stream, false);
  assert.match(requests[0].body.messages[0].content, /Revisa el proyecto/);
  assert.equal(requests[0].body.messages[1].content, '{"request":"Lee el contexto."}');
  assert.equal(actions[0].signal.aborted, false);
  assert.deepEqual(actions[0].args, { path: 'README.md' });
  assert.equal(actions[0].config.writable, true);
  assert.deepEqual(requests[1].body.messages.at(-1), {
    role: 'tool', tool_call_id: 'tool-call-1', content: '{"content":"Project introduction"}',
  });
  assert.deepEqual(events, [
    { kind: 'model-request', provider: 'nvidia', phase: 'started' },
    { kind: 'model-request', provider: 'nvidia', phase: 'started' },
  ]);
});

test('uses a fixed OpenRouter endpoint, a free-only route, and the same validated tool loop', async () => {
  const reasoning = [{ type: 'reasoning.text', text: 'Leer el proyecto' }];
  const { requests, events, actions, run } = setup([
    Response.json({ choices: [{ message: {
      role: 'assistant', content: null, tool_calls: [toolCall()], reasoning_details: reasoning,
    }, finish_reason: 'tool_calls' }] }),
    answer(JSON.stringify({ text: apiKey })),
  ], { apiKey: openRouterKey, model: openRouterModel, redactSecrets: [apiKey] }, createOpenRouterTurn);
  const result = await run({ context: JSON.stringify({ accidentallyIncluded: apiKey, openRouterKey }) });

  assert.equal(result.result.text, '[redactado]');
  assert.equal(actions.length, 1);
  assert.equal(requests[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(new Headers(requests[0].request.headers).get('authorization'), 'Bearer ' + openRouterKey);
  assert.equal(requests[0].request.redirect, 'error');
  assert.equal(requests[0].body.model, openRouterModel);
  assert.deepEqual(requests[0].body.provider, {
    require_parameters: true, max_price: { prompt: 0, completion: 0, request: 0 },
  });
  assert.equal(requests[0].body.reasoning_effort, undefined);
  assert.deepEqual(requests[0].body.tools, [definition]);
  assert.ok(requests.every(({ request }) => !request.body.includes(apiKey) && !request.body.includes(openRouterKey)));
  assert.deepEqual(requests[1].body.messages.at(-2).reasoning_details, reasoning);
  assert.deepEqual(requests[1].body.messages.at(-1), {
    role: 'tool', tool_call_id: 'tool-call-1', content: '{"content":"Project introduction"}',
  });
  assert.deepEqual(events, Array.from({ length: 2 }, () =>
    ({ kind: 'model-request', provider: 'openrouter', phase: 'started' })));
});

test('rejects a non-free OpenRouter model before sending any request', () => {
  assert.throws(() => setup([], { model: 'nvidia/nemotron-3.5-super-vl' }, createOpenRouterTurn),
    /gratuito/i);
});

test('reports OpenRouter quota and never polls a deferred OpenRouter response', async () => {
  for (const [response, reason] of [
    [Response.json({ error: { code: 429, message: openRouterKey } }), 'rate_limit'],
    [Response.json({ error: { code: 402, message: openRouterKey } }, { status: 402 }), 'shared_quota'],
    [new Response(null, { status: 202, headers: { Location: 'https://untrusted.example' } }), 'invalid_output'],
  ]) {
    const { run, requests, events } = setup([response],
      { model: openRouterModel, apiKey: openRouterKey }, createOpenRouterTurn);
    await assert.rejects(run(), error => error.providerFailure === reason &&
      error.message.includes('OpenRouter') && !error.message.includes(openRouterKey));
    assert.equal(requests.length, 1);
    assert.deepEqual(events, ['started', 'failed'].map(phase =>
      ({ kind: 'model-request', provider: 'openrouter', phase })));
  }
});

test('repairs structured output once with tools disabled and validates nested fields locally', async () => {
  const { requests, run, actions } = setup([
    answer('{"items":[{"ready":"yes"}]}'),
    answer('{"items":[{"ready":true}]}'),
  ]);
  const schema = {
    type: 'object', required: ['items'], additionalProperties: false,
    properties: { items: { type: 'array', items: {
      type: 'object', required: ['ready'], additionalProperties: false, properties: { ready: { type: 'boolean' } },
    } } },
  };
  const outcome = await run({ outputSchema: schema });
  assert.deepEqual(outcome, {
    result: { items: [{ ready: true }] }, verificationSucceeded: false, toolActivity: false,
  });
  assert.equal(requests[1].body.tool_choice, 'none');
  assert.deepEqual(requests[1].body.response_format, {
    type: 'json_schema', json_schema: { name: 'dashboard_result', schema },
  });
  assert.equal(actions.length, 0);
});

test('rejects unauthorized and malformed tool calls before running any in the batch', async () => {
  for (const badCall of [
    toolCall('{"path":"README.md"}', 'shell', 'bad-call'),
    toolCall('[]', 'read_file', 'bad-call'),
    toolCall('{"path":"README.md"}', 'read_file', 'tool-call-1'),
    toolCall('{"path":"README.md","extra":true}', 'read_file', 'bad-call'),
  ]) {
    const { run, actions, requests } = setup([
      answer(null, [toolCall(), badCall]), answer(null, [toolCall(), badCall]),
    ]);
    await assert.rejects(run(), { providerFailure: 'invalid_output' });
    assert.equal(actions.length, 0);
    assert.equal(requests.length, 2);
  }
});

test('redacts provider errors while classifying quotas and emitting usage failures', async () => {
  const { run, events } = setup([
    Response.json({ error: { message: 'Account quota exceeded', secret: apiKey } }, { status: 429 }),
  ]);
  await assert.rejects(run(), error =>
    error.providerFailure === 'shared_quota' && !error.message.includes(apiKey) && !error.message.includes('Account'));
  assert.deepEqual(events, [
    { kind: 'model-request', provider: 'nvidia', phase: 'started' },
    { kind: 'model-request', provider: 'nvidia', phase: 'failed' },
  ]);
});

test('aborts a waiting HTTP request and reports a provider timeout', async () => {
  const { run, requests } = setup([request => new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout signal did not arrive')), 500);
    request.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(request.signal.reason);
    }, { once: true });
  })]);
  await assert.rejects(run({ timeoutMs: 20 }), { providerFailure: 'timeout' });
  assert.equal(requests[0].request.signal.aborted, true);
});

test('malformed output after a write retains tool activity for interruption handling', async () => {
  const { run } = setup([
    answer(null, [toolCall()]),
    answer('{"text":1}'),
    answer('Still invalid'),
  ]);
  await assert.rejects(run({ writable: true }), { providerFailure: 'invalid_output', toolActivity: true });
});

test('stops reading an oversized upstream body before parsing it', async () => {
  const { run, events } = setup([new Response('x'.repeat(1024 * 1024 + 1))]);
  await assert.rejects(run(), { providerFailure: 'invalid_output' });
  assert.deepEqual(events.map(({ phase }) => phase), ['started', 'failed']);
});

test('polls a deferred completion on the fixed NVIDIA origin without using a redirect target', async () => {
  const id = 'fd5dec96-a33e-4bba-93a2-af7133276943';
  const { run, requests } = setup([
    new Response(null, { status: 202, headers: { 'nvcf-reqid': id, Location: 'https://untrusted.example/status' } }),
    answer('{"text":"Recuperado"}'),
  ]);
  const { result } = await run();
  assert.equal(result.text, 'Recuperado');
  assert.deepEqual(requests.map(({ url, request }) => [url, request.method]), [
    ['https://integrate.api.nvidia.com/v1/chat/completions', 'POST'],
    ['https://integrate.api.nvidia.com/v1/status/' + id, 'GET'],
  ]);
});

test('fails closed on an invalid deferred request identifier', async () => {
  const { run, requests } = setup([
    new Response(null, { status: 202, headers: { 'nvcf-reqid': '../../untrusted' } }),
  ]);
  await assert.rejects(run(), { providerFailure: 'invalid_output' });
  assert.equal(requests.length, 1);
});

test('keeps authentication failures final when the upstream diagnostic is misleading', async () => {
  const { run } = setup([Response.json({ error: { message: 'model unavailable' } }, { status: 401 })]);
  await assert.rejects(run(), { providerFailure: 'authentication' });
});

test('does not copy the API key into prompts, tool results, or user-facing output', async () => {
  const { run, requests } = setup([
    answer(null, [toolCall()]),
    answer(JSON.stringify({ text: apiKey })),
  ], {
    createTools: () => ({
      definitions: [definition],
      run: async () => ({ content: apiKey }),
      verificationSucceeded: () => false,
      toolActivity: () => true,
    }),
  });
  const { result } = await run({ context: JSON.stringify({ accidentalCredential: apiKey }) });
  assert.equal(result.text, '[redactado]');
  assert.ok(requests.every(({ request }) => !request.body.includes(apiKey)));
});

test('returns a safe tool error to the model when the worker fails or exceeds its output bound', async () => {
  const { run, requests } = setup([
    answer(null, [toolCall(), toolCall(undefined, undefined, 'tool-call-2')]),
    answer('{"text":"Revisión limitada"}'),
  ], {
    createTools: () => {
      let calls = 0;
      return {
        definitions: [definition],
        async run() {
          if (++calls === 1) throw new Error('Worker failure mentioning ' + apiKey);
          return { content: 'x'.repeat(49 * 1024) };
        },
        verificationSucceeded: () => false,
        toolActivity: () => true,
      };
    },
  });
  await run();
  const replies = requests[1].body.messages.filter(message => message.role === 'tool');
  assert.deepEqual(replies.map(({ content }) => JSON.parse(content)), [
    { ok: false, error: 'No se pudo ejecutar la herramienta.' },
    { ok: false, error: 'El resultado de la herramienta supera el tamaño permitido.' },
  ]);
});

test('rejects empty or non-JSON responses and messages outside the assistant protocol', async () => {
  for (const response of [
    new Response(null),
    new Response('not json'),
    Response.json({ choices: [{ message: { role: 'system', content: '{"text":"Rejected"}' } }] }),
  ]) {
    const { run } = setup([response]);
    await assert.rejects(run(), { providerFailure: 'invalid_output' });
  }
});

test('enforces the request, action-batch, and turn budgets', async () => {
  const noRequest = setup([]);
  await assert.rejects(noRequest.run({ context: 'x'.repeat(1024 * 1024) }), { providerFailure: 'invalid_output' });
  assert.equal(noRequest.requests.length, 0);

  const manyCalls = setup([answer(null, Array.from({ length: 9 }, (_, index) =>
    toolCall(undefined, undefined, 'batch-' + index)))]);
  await assert.rejects(manyCalls.run(), { providerFailure: 'invalid_output' });
  assert.equal(manyCalls.actions.length, 0);

  const repeated = setup(Array.from({ length: 16 }, (_, index) =>
    answer(null, [toolCall(undefined, undefined, 'round-' + index)])));
  await assert.rejects(repeated.run(), { providerFailure: 'invalid_output', toolActivity: true });
  assert.equal(repeated.actions.length, 16);
});
