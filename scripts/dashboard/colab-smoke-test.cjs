#!/usr/bin/env node
'use strict';

const { once } = require('node:events');
const { mkdtemp, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { createDashboardServer } = require('../dashboard-web.js');
const { createRuntime } = require('./runtime.cjs');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function waitForModelReady(baseUrl, { fetchImpl = globalThis.fetch, timeoutMs = 300000, pollMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const modelsUrl = baseUrl.replace(/\/$/, '') + '/models';
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(modelsUrl, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const payload = await res.json();
        const ids = (payload?.data || []).map(item => item.id).filter(Boolean);
        if (ids.length > 0) return ids;
      }
    } catch {
      // Server still starting up.
    }
    await sleep(pollMs);
  }
  throw new Error(`El servidor en ${modelsUrl} no estuvo listo antes de ${Math.round(timeoutMs / 1000)}s.`);
}

async function runRehearsal({
  baseUrl = process.env.ECC_DASHBOARD_LOCAL_MODEL_URL || 'http://127.0.0.1:8000/v1',
  model = process.env.ECC_DASHBOARD_LOCAL_MODEL || '',
  localFetch = globalThis.fetch,
  nvidiaTools,
  readyTimeoutMs = 300000,
  stepTimeoutMs = 180000,
  log = console.log,
} = {}) {
  const startedAt = Date.now();
  log(`[1/5] Esperando servidor OpenAI-compatible en ${baseUrl}...`);
  const availableModels = await waitForModelReady(baseUrl, { fetchImpl: localFetch, timeoutMs: readyTimeoutMs });
  const chosenModel = model || availableModels[0];
  log(`      Modelo activo: ${chosenModel}`);

  const dir = await mkdtemp(path.join(tmpdir(), 'ecc-colab-rehearsal-'));
  const runtime = createRuntime({
    binary: '/nonexistent/codex',
    modelMode: 'nvidia-direct',
    nvidiaApiKey: '',
    openRouterApiKey: '',
    localModelUrl: baseUrl,
    localModel: chosenModel,
    localPriority: 'primary',
    nvidiaWorkspaceRoot: dir,
    ...(nvidiaTools ? { nvidiaTools } : {}),
    localFetch,
    timeoutMs: stepTimeoutMs,
  });

  const server = createDashboardServer({ workspaceDataDir: dir, workspaceRuntime: runtime });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;

    async function api(route, body) {
      const res = await fetch(origin + '/api/workspace' + route, body === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status} en ${route}: ${data.error || JSON.stringify(data)}`);
      return data;
    }

    async function settle(conversationId) {
      const deadline = Date.now() + stepTimeoutMs;
      while (Date.now() < deadline) {
        const { conversation } = await api('/conversations/' + conversationId);
        if (!conversation.busy) return conversation;
        await sleep(500);
      }
      throw new Error('Tiempo agotado esperando la respuesta del dashboard.');
    }

    log('[2/5] Creando proyecto de ensayo...');
    const { project, conversation } = await api('/projects', {
      name: 'Ensayo Hackathon L4',
      mode: 'greenfield',
    });

    log('[3/5] Probando chat con adjunto de imagen (visión)...');
    await api('/conversations/' + conversation.id + '/messages', {
      kind: 'chat',
      text: 'Confirma brevemente que recibiste la imagen adjunta.',
      files: [{ path: 'test.png', content: TINY_PNG_BASE64 }],
    });
    const afterVision = await settle(conversation.id);
    const visionReply = afterVision.messages.filter(m => m.role === 'assistant').at(-1);
    if (!visionReply?.text) throw new Error('El modelo no respondió al turno de visión.');
    log(`      Visión OK: "${visionReply.text.slice(0, 90)}"`);

    log('[4/5] Preparando plan de código...');
    await api('/conversations/' + conversation.id + '/messages', {
      kind: 'plan',
      text: 'Crea una función sum(a, b) en sum.cjs y su prueba Node en sum.test.cjs que verifique sum(2, 3) === 5.',
    });
    const planned = await settle(conversation.id);
    if (planned.run?.status !== 'awaiting_approval') {
      throw new Error(`Se esperaba awaiting_approval pero el plan quedó en ${planned.run?.status}: ${planned.run?.error || ''}`);
    }
    log(`      Plan listo (${planned.run.steps.length} pasos).`);

    log('[5/5] Aprobando plan y ejecutando tdd-guide...');
    await api('/conversations/' + conversation.id + '/approve', { runId: planned.run.id });
    const executed = await settle(conversation.id);
    const files = await readdir(project.target);
    if (executed.run?.status !== 'completed') {
      throw new Error(`Ejecución terminó en ${executed.run?.status}: ${executed.run?.error || 'sin detalle'}`);
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    log(`\n✅ ENSAYO GENERAL COMPLETADO EN ${elapsedSec}s`);
    log(`   Modelo: ${chosenModel}`);
    log(`   Archivos generados: ${files.join(', ') || '(ninguno)'}`);
    return { model: chosenModel, files, run: executed.run, visionReply: visionReply.text };
  } finally {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
    await rm(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runRehearsal().catch(error => {
    console.error('\n❌ ENSAYO FALLIDO:', error.message);
    process.exit(1);
  });
}

module.exports = { waitForModelReady, runRehearsal };
