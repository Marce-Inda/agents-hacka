'use strict';

const { timingSafeEqual } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const ROUTES = new Set(['/v1/responses', '/v1/responses/compact']);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REQUEST_HEADERS = ['accept', 'content-encoding', 'content-length', 'content-type', 'openai-beta', 'user-agent'];
const RESPONSE_HEADERS = ['content-encoding', 'content-length', 'content-type', 'retry-after'];
const SSE_FAILURE = /^(?:event:\s*(?:error|response\.(?:failed|incomplete))\s*$|data:\s*\{\s*"type"\s*:\s*"(?:error|response\.(?:failed|incomplete))")/;
const TOKEN_PATTERN = /^[!-~]{1,1024}$/;

function localGateway(value) {
  let url;
  try { url = new URL(value); } catch {
    throw new Error('La URL del puente de modelos debe ser local y terminar en /v1.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname) ||
      url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) {
    throw new Error('La URL del puente de modelos debe ser local y terminar en /v1.');
  }
  return url.origin;
}

function selectedHeaders(headers, allowlist) {
  return Object.fromEntries(allowlist.filter(name => headers[name] !== undefined)
    .map(name => [name, headers[name]]));
}

function authorized(value, expected) {
  const submitted = Buffer.from(typeof value === 'string' ? value : '');
  return submitted.length === expected.length && timingSafeEqual(submitted, expected);
}

function sendError(response, status, message) {
  if (response.destroyed) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: { message } }));
}

function watchStreamFailure(onFailure) {
  // A Responses stream can report failure after returning HTTP 200. Inspect
  // only each line's prefix and forward the original stream unchanged.
  let prefix = '';
  return chunk => {
    const lines = chunk.toString('utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      prefix = ((index === 0 ? prefix : '') + line).slice(0, 160);
      if (SSE_FAILURE.test(prefix)) onFailure();
    }
  };
}

function streamResponse(incoming, response, failure) {
  const status = incoming.statusCode;
  if (status < 200 || status >= 300) failure();
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    incoming.resume();
    const denied = status === 401 || status === 403;
    sendError(response, denied ? status : 502, denied ? 'El puente local rechazó la solicitud.' : 'El puente local devolvió una redirección.');
    return;
  }
  const headers = selectedHeaders(incoming.headers, RESPONSE_HEADERS);
  response.writeHead(status, headers);
  if (/^text\/event-stream(?:;|$)/i.test(headers['content-type'] || '')) {
    incoming.on('data', watchStreamFailure(failure));
  }
  incoming.on('aborted', () => { failure(); response.destroy(); });
  incoming.on('error', () => { failure(); response.destroy(); });
  incoming.pipe(response);
}

function notify(onRequest, phase) {
  try {
    onRequest(phase);
  } catch {
    // A telemetry write failure must not escape an HTTP event handler.
  }
}

function dial(target, options, callback) {
  const transport = target.protocol === 'https:' ? https : http;
  const loopbacks = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  const lookup = target.hostname === 'localhost' ? (_host, settings, done) => {
    const addresses = settings.family ? loopbacks.filter(entry => entry.family === settings.family) : loopbacks;
    if (settings.all) done(null, addresses);
    else if (addresses.length) done(null, addresses[0].address, addresses[0].family);
    else done(new Error('Familia de red no disponible.'));
  } : undefined;
  return transport.request(target, { ...options, lookup, autoSelectFamily: true, agent: false }, callback);
}

function forward(request, response, { target, token, onRequest }) {
  let failed = false;
  const failure = () => {
    if (failed) return;
    failed = true;
    notify(onRequest, 'failed');
  };
  const failConnection = () => {
    failure();
    sendError(response, 502, 'No se pudo conectar con el puente local.');
  };
  notify(onRequest, 'started');
  const headers = {
    ...selectedHeaders(request.headers, REQUEST_HEADERS),
    authorization: `Bearer ${token}`,
    'accept-encoding': 'identity',
  };
  const upstream = dial(target, { method: 'POST', headers }, incoming => streamResponse(incoming, response, failure));
  upstream.on('error', failConnection);
  request.on('error', () => upstream.destroy());
  request.on('aborted', () => upstream.destroy());
  response.on('close', () => {
    if (response.writableFinished) return;
    failure();
    upstream.destroy();
  });
  request.pipe(upstream);
}

async function openModelUsageProxy({ url, token, clientToken = token, onRequest = () => {} }) {
  const origin = localGateway(url);
  if (typeof token !== 'string' || typeof clientToken !== 'string' ||
      !TOKEN_PATTERN.test(token) || !TOKEN_PATTERN.test(clientToken)) {
    throw new Error('El puente local requiere un token válido.');
  }
  const expected = Buffer.from(`Bearer ${clientToken}`);
  const server = http.createServer((request, response) => {
    const validRoute = request.method === 'POST' && ROUTES.has(request.url);
    if (!validRoute || !authorized(request.headers.authorization, expected)) {
      request.resume();
      if (validRoute) sendError(response, 401, 'Acceso no autorizado.');
      else sendError(response, 404, 'Ruta no disponible.');
      return;
    }
    forward(request, response, { target: new URL(request.url, origin), token, onRequest });
  });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let closing;
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close() {
      if (!closing) closing = new Promise(resolve => {
        server.close(resolve);
        for (const socket of sockets) socket.destroy();
      });
      return closing;
    },
  };
}

module.exports = { openModelUsageProxy };
