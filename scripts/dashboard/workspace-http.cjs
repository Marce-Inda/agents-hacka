'use strict';

const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { getAgentDataHome } = require('../lib/utils');
const { createRuntime } = require('./runtime.cjs');
const { createWorkspaceService } = require('./workspace-service.cjs');
const { createStore } = require('./workspace-store.cjs');

const JSON_LIMIT = 18 * 1024 * 1024;
const ID = '[a-zA-Z0-9_-]{1,80}';
const ROUTES = [
  ['GET', /^\/api\/workspace$/, service => service.list()],
  ['POST', /^\/api\/workspace\/projects$/, (service, body) => service.createProject(body), 201],
  ['POST', new RegExp(`^/api/workspace/projects/(${ID})/brief$`),
    (service, body, id) => ({ project: service.saveProjectBrief(id, body) })],
  ['GET', new RegExp(`^/api/workspace/projects/(${ID})/export$`),
    (service, _body, id) => service.exportProjectContinuity(id)],
  ['POST', new RegExp(`^/api/workspace/projects/(${ID})/import$`),
    (service, body, id) => ({ project: service.importProjectContinuity(id, body) })],
  ['POST', new RegExp(`^/api/workspace/projects/(${ID})/conversations$`),
    (service, body, id) => ({ conversation: service.createConversation(id, body) }), 201],
  ['GET', new RegExp(`^/api/workspace/conversations/(${ID})$`),
    (service, _body, id) => service.getConversation(id)],
  ['POST', new RegExp(`^/api/workspace/conversations/(${ID})/messages$`),
    (service, body, id) => ({ conversation: service.postMessage(id, body) }), 202],
  ['POST', new RegExp(`^/api/workspace/conversations/(${ID})/approve$`),
    (service, body, id) => ({ conversation: service.approve(id, body) }), 202],
  ['POST', new RegExp(`^/api/workspace/conversations/(${ID})/resume$`),
    (service, body, id) => ({ conversation: service.resume(id, body) }), 202],
];
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/workspace-assets/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/workspace-assets/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/workspace-assets/workspace-ui.js', ['workspace-ui.js', 'text/javascript; charset=utf-8']],
  ['/workspace-assets/jade-slash.webp', ['art/jade-slash.webp', 'image/webp']],
  ['/workspace-assets/katana-desenfundada.webp', ['art/katana-desenfundada.webp', 'image/webp']],
  ['/workspace-assets/katana-en-vaina.webp', ['art/katana-en-vaina.webp', 'image/webp']],
  ['/workspace-assets/guarda-katana.webp', ['art/guarda-katana.webp', 'image/webp']],
]);
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

async function parseBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw httpError(415, 'Este endpoint acepta JSON.');
  }
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
    throw httpError(403, 'La solicitud debe venir de este panel.');
  }
  if (Number(req.headers['content-length']) > JSON_LIMIT) {
    throw httpError(413, 'Los adjuntos superan el tamaño permitido.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= JSON_LIMIT) chunks.push(chunk);
  }
  if (size > JSON_LIMIT) throw httpError(413, 'Los adjuntos superan el tamaño permitido.');
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'JSON inválido.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Envía un objeto JSON.');
  }
  return body;
}

function sendJson(res, code, body) {
  res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function createWorkspaceHandler({ dataDir, runtime, reportError }) {
  let service;

  function getService() {
    if (!service) {
      const workspaceDirectory = dataDir || process.env.ECC_DASHBOARD_DATA_DIR ||
        path.join(getAgentDataHome(), 'dashboard-workspaces');
      service = createWorkspaceService({
        store: createStore({ dataDir: workspaceDirectory }),
        runtime: runtime || createRuntime({ nvidiaWorkspaceRoot: workspaceDirectory }),
        reportError,
      });
    }
    return service;
  }

  async function respond(req, res, pathname) {
    const asset = ASSETS.get(pathname);
    if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
      const [name, contentType] = asset;
      const data = await readFile(path.join(__dirname, name));
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': contentType });
      res.end(req.method === 'HEAD' ? undefined : data);
      return;
    }
    for (const [method, pattern, handle, status] of ROUTES) {
      const matched = req.method === method && pattern.exec(pathname);
      if (matched) {
        const body = method === 'POST' ? await parseBody(req) : undefined;
        return sendJson(res, status || 200, handle(getService(), body, matched[1]));
      }
    }
    sendJson(res, 404, { error: 'Ruta desconocida.' });
  }

  return (req, res, pathname) => {
    if (!ASSETS.has(pathname) && !pathname.startsWith('/workspace-assets/') &&
        pathname !== '/api/workspace' && !pathname.startsWith('/api/workspace/')) return false;
    respond(req, res, pathname).catch(error => {
      const clientError = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500;
      if (!clientError) reportError('[ECC] Workspace dashboard:', error);
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, clientError ? error.statusCode : 500, {
          error: clientError ? error.message : 'No se pudo completar la solicitud del espacio de trabajo.',
        });
      }
    });
    return true;
  };
}

module.exports = { createWorkspaceHandler };
