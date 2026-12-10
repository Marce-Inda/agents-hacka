'use strict';

const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const test = require('node:test');
const path = require('node:path');

class Node {
  constructor(tag) {
    this.tag = tag;
    this.attributes = {};
    this.handlers = {};
    this.children = [];
  }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(key, handler) { this.handlers[key] = handler; }
  append(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  focus() {}
  find(predicate) {
    if (predicate(this)) return this;
    return this.children.map(child => child instanceof Node && child.find(predicate)).find(Boolean);
  }
  get textContent() {
    return this.children.map(child => child instanceof Node ? child.textContent : child).join(' ');
  }
}

async function components() {
  const source = await readFile(path.join(__dirname, '../../scripts/dashboard/workspace-ui.js'));
  return import('data:text/javascript;base64,' + source.toString('base64'));
}

test('the project card shows work from another chat and preserves an unsaved brief during refresh', async () => {
  const { createProjectContinuity } = await components();
  global.document = { createElement: tag => new Node(tag) };
  const opened = [];
  const card = createProjectContinuity({ onOpen: value => opened.push(value) });
  const continuity = {
    brief: { objective: 'Demo del mapa' },
    checkpoint: {
      conversationId: 'previous-chat', status: 'blocked',
      steps: [{ agent: 'tdd-guide', status: 'completed', responsibility: 'Crear mapa' }],
      recentVerified: [{ agent: 'planner', responsibility: 'Definir el mapa', runId: 'older-plan' }],
      next: { responsibility: 'Validar ruta' },
      error: 'Falta revisar los datos',
    },
  };
  card.refresh(continuity, 'current-chat');
  assert.match(card.view.textContent, /Dónde quedamos.*Demo del mapa.*Validar ruta/s);
  assert.match(card.view.textContent, /Crear mapa/);
  assert.match(card.view.textContent, /Definir el mapa/);
  assert.match(card.view.textContent, /Falta revisar los datos/);
  card.view.find(node => node.tag === 'button' && node.textContent === 'Abrir conversación').handlers.click();
  assert.deepEqual(opened, ['previous-chat']);

  card.view.find(node => node.tag === 'button' && node.textContent === 'Editar ficha').handlers.click();
  const objective = card.view.find(node => node.attributes.id === 'continuity-objective');
  objective.value = 'Un borrador aún sin guardar';
  card.refresh({ ...continuity, checkpoint: { ...continuity.checkpoint, error: 'Nuevo estado' } }, 'current-chat');
  assert.equal(objective.value, 'Un borrador aún sin guardar');
  assert.equal(card.view.find(node => node.attributes.id === 'continuity-objective'), objective);
});

test('an interrupted write requires an explicit review before requesting a resume', async () => {
  const { createRunView } = await components();
  global.document = { createElement: tag => new Node(tag) };
  const resumed = [];
  const run = createRunView({
    id: 'interrupted', status: 'blocked', steps: [], resume: { requiresReview: true, reviewId: 'fresh-review' },
    changes: { complete: false, total: 1, files: [{ kind: 'modified', path: 'app.js' }] },
  }, new Set(), () => {}, false, (id, reviewed, reviewId) => resumed.push({ id, reviewed, reviewId }));
  assert.match(run.textContent, /La comprobación fue parcial/);
  const control = run.find(node => node.tag === 'button' && node.textContent === 'Continuar plan');
  const checkbox = run.find(node => node.attributes.type === 'checkbox');
  assert.equal(control.disabled, true);
  control.handlers.click();
  assert.deepEqual(resumed, []);
  checkbox.checked = true;
  checkbox.handlers.change();
  assert.equal(control.disabled, false);
  control.handlers.click();
  assert.deepEqual(resumed, [{ id: 'interrupted', reviewed: true, reviewId: 'fresh-review' }]);
});

test('the plan names each delivery and shows measured requests separately by provider', async () => {
  const { createRunView } = await components();
  global.document = { createElement: tag => new Node(tag) };
  const run = createRunView({
    id: 'delivery-run', status: 'running',
    usage: { nvidia: { requests: 5, failed: 1 }, openrouter: { requests: 2, failed: 0 } },
    steps: [
      { id: '1', agent: 'tdd-guide', title: 'Crear eventos', status: 'completed', criteria: ['El evento se guarda'],
        usage: { nvidia: { requests: 3, failed: 1 } } },
      { id: '2', agent: 'tdd-guide', title: 'Ver la agenda', status: 'running', dependsOn: ['1'], criteria: ['La agenda muestra el evento'] },
    ],
  }, new Set(['2']), () => {});
  assert.match(run.textContent, /NVIDIA · 5 solicitudes · 1 fallida/);
  assert.match(run.textContent, /OpenRouter · 2 solicitudes/);
  assert.match(run.textContent, /Ahora.*Ver la agenda/s);
  const first = run.find(node => node.attributes['data-step-id'] === '1');
  const second = run.find(node => node.attributes['data-step-id'] === '2');
  assert.match(first.textContent, /Crear eventos.*tdd-guide.*NVIDIA · 3 solicitudes · 1 fallida/s);
  assert.match(first.textContent, /El evento se guarda/);
  assert.match(second.textContent, /Depende de Crear eventos/);
  assert.match(second.textContent, /La agenda muestra el evento/);
});

test('a plan without provider telemetry is shown as unmeasured', async () => {
  const { createRunView } = await components();
  global.document = { createElement: tag => new Node(tag) };
  const run = createRunView({ id: 'local-run', status: 'completed', steps: [] }, new Set(), () => {});
  assert.match(run.textContent, /Sin medición de solicitudes/);
  assert.doesNotMatch(run.textContent, /0 solicitudes/);
});
