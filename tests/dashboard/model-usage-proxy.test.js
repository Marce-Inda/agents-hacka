'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { openModelUsageProxy } = require('../../scripts/dashboard/model-usage-proxy.cjs');

const upstreamToken = 'test-upstream-token';
const clientToken = 'test-client-token';
const headers = { authorization: `Bearer ${clientToken}`, 'content-type': 'application/json' };

async function fixture(t, handler, record) {
  const upstream = http.createServer(handler);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const events = [];
  const proxy = await openModelUsageProxy({
    url: `http://127.0.0.1:${upstream.address().port}/v1`,
    token: upstreamToken,
    clientToken,
    onRequest: phase => { events.push(phase); record?.(phase); },
  });
  t.after(async () => {
    await proxy.close();
    upstream.close();
    upstream.closeAllConnections();
  });
  const post = (route = '/responses', override = {}) => fetch(proxy.url + route, {
    method: 'POST',
    headers,
    body: '{"stream":true}',
    ...override,
  });
  return { proxy, post, events };
}

test('streams responses and exchanges the client token for the provider token', async t => {
  let forwarded;
  let finish;
  const streamed = new Promise(resolve => { finish = resolve; });
  const { post, events } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded = { path: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: response.created\n\n');
    await streamed;
    res.end('event: response.completed\n\n');
  });
  const response = await post();
  assert.equal(response.status, 200);
  assert.deepEqual(forwarded, {
    path: '/v1/responses',
    authorization: `Bearer ${upstreamToken}`,
    body: '{"stream":true}',
  });
  const reader = response.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /response\.created/);
  assert.deepEqual(events, ['started']);
  finish();
  assert.match(Buffer.from((await reader.read()).value).toString(), /response\.completed/);
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(events, ['started']);
});

test('rejects unauthorized callers, methods and unapproved paths before forwarding', async t => {
  const { post, proxy, events } = await fixture(t, (_req, res) => res.end('unexpected'));
  assert.equal((await post('/responses', { headers: { authorization: `Bearer ${upstreamToken}` } })).status, 401);
  assert.equal((await fetch(proxy.url + '/responses', { headers })).status, 404);
  assert.equal((await post('/responses?redirect=1')).status, 404);
  assert.equal((await post('/responses/%2E%2E/admin')).status, 404);
  assert.deepEqual(events, []);
  await assert.rejects(openModelUsageProxy({
    url: 'https://api.example.org/v1',
    token: upstreamToken,
  }), /local/);
});

test('counts each quota rejection and streamed provider failure once', async t => {
  let requests = 0;
  const { post, events } = await fixture(t, async (req, res) => {
    req.resume();
    if (++requests === 1) {
      res.writeHead(429, { 'retry-after': '10', 'content-type': 'application/json' });
      res.end('{"error":"quota"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.');
    await new Promise(resolve => setImmediate(resolve));
    res.end('failed","response":{"error":{"code":"rate_limit"}}}\n\n');
  });
  const limited = await post();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '10');
  assert.equal(await limited.text(), '{"error":"quota"}');
  const streamed = await post();
  assert.match(await streamed.text(), /response\.failed/);
  assert.deepEqual(events, ['started', 'failed', 'started', 'failed']);
});

test('forwards compaction and protects inference from metering failures', async t => {
  let received;
  const { post, events } = await fixture(t, (req, res) => {
    req.resume();
    received = req.url;
    res.end('ok');
  }, () => { throw new Error('fixture unavailable store'); });
  const response = await post('/responses/compact');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');
  assert.equal(received, '/v1/responses/compact');
  assert.deepEqual(events, ['started']);
});

test('maps a broken provider connection to a safe gateway error', async t => {
  const { post, events } = await fixture(t, req => req.socket.destroy());
  const response = await post();
  assert.equal(response.status, 502);
  assert.match(await response.text(), /puente local/);
  assert.deepEqual(events, ['started', 'failed']);
});

test('closing the proxy aborts a pending response and releases its listener', async t => {
  const { post, proxy, events } = await fixture(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: response.created\n\n');
  });
  const response = await post();
  const reader = response.body.getReader();
  await reader.read();
  await proxy.close();
  await proxy.close();
  await assert.rejects(reader.read());
  assert.deepEqual(events, ['started', 'failed']);
});
