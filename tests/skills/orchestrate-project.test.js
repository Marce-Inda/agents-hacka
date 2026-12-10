'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const skill = 'orchestrate-project';
const script = path.join(root, 'skills', skill, 'scripts', 'plan.cjs');
const { buildPlan } = require(script);

const existing = { mode: 'existing', operation: 'feature', request: 'Agregar exportación CSV', target: path.resolve('reporting-app') };
const greenfield = { mode: 'greenfield', request: 'Crear un gestor de tareas', target: path.resolve('new-app') };
const agents = plan => plan.steps.map(step => step.agent);

test('a greenfield idea is planned, architected, built and reviewed in order', () => {
  const plan = buildPlan(greenfield);
  assert.equal(plan.workflow, 'orch-build-mvp');
  assert.equal(plan.target, greenfield.target);
  assert.deepEqual(agents(plan), ['planner', 'architect', 'tdd-guide', 'code-reviewer']);
  assert.match(plan.steps[0].responsibility, /specification/);
  assert.match(plan.steps[2].responsibility, /end-to-end/);
});

test('a greenfield spec is retained without replacing it with a new specification', () => {
  const specPath = 'docs/Plan técnico.md';
  const plan = buildPlan({ ...greenfield, specPath });
  assert.equal(plan.specPath, specPath);
  assert.match(plan.steps[0].responsibility, /existing specification/);
});

test('a greenfield plan verifies sequential deliveries before a single final review', () => {
  const slices = [
    { title: 'Crear un evento', criteria: ['Un evento aparece en la agenda'] },
    { title: 'Filtrar eventos', criteria: ['El filtro conserva los eventos de la fecha elegida'] },
  ];
  const plan = buildPlan({ ...greenfield, slices });
  assert.deepEqual(agents(plan), ['planner', 'architect', 'tdd-guide', 'tdd-guide', 'code-reviewer']);
  assert.deepEqual(plan.steps.slice(2, 4).map(({ title, criteria }) => ({ title, criteria })), slices);
  assert.ok(plan.steps.slice(2, 4).every(step => step.responsibility.includes(step.title)));
  assert.throws(() => buildPlan({ ...greenfield, slices: [...slices, ...slices, slices[0]] }), /slices/);
  assert.throws(() => buildPlan({ ...greenfield, slices: [{ title: 'Sin prueba', criteria: [] }] }), /slices/);
  assert.throws(() => buildPlan({ ...existing, slices }), /slices/);
});

test('a feature starts with repo exploration and adds evidence-based reviewers after implementation', () => {
  const plan = buildPlan({ ...existing, architecture: true, reviewers: ['react-reviewer', 'react-reviewer'], security: true });
  assert.equal(plan.workflow, 'orch-add-feature');
  assert.deepEqual(agents(plan), [
    'code-explorer', 'planner', 'code-architect', 'tdd-guide',
    'code-reviewer', 'react-reviewer', 'security-reviewer'
  ]);
  assert.deepEqual(agents(buildPlan(existing)), ['code-explorer', 'planner', 'tdd-guide', 'code-reviewer']);
});

test('fixes, behavior changes and refactors preserve their distinct test-first instructions', () => {
  const cases = [
    ['fix', 'orch-fix-defect', /Reproduce/],
    ['change', 'orch-change-feature', /Update/],
    ['refactor', 'orch-refine-code', /Lock in/],
  ];
  for (const [operation, workflow, responsibility] of cases) {
    const plan = buildPlan({ ...existing, operation });
    assert.equal(plan.workflow, workflow);
    assert.match(plan.steps.find(step => step.agent === 'tdd-guide').responsibility, responsibility);
  }
});

test('invalid intake reports a clear error and cannot select arbitrary agents', () => {
  const cases = [
    [null, /intake/],
    [{ ...existing, mode: 'unknown' }, /mode/],
    [{ ...existing, operation: 'unknown' }, /operation/],
    [{ ...existing, operation: ['feature'] }, /operation/],
    [{ ...existing, request: ' ' }, /request/],
    [{ ...existing, target: ' ' }, /target/],
    [{ ...existing, target: 'reporting-app' }, /target/],
    [{ ...existing, security: 'false' }, /security/],
    [{ ...existing, architecture: 1 }, /architecture/],
    [{ ...existing, reviewers: ['../custom-reviewer'] }, /reviewers/],
    [{ ...existing, reviewers: 'react-reviewer' }, /reviewers/],
    [{ ...existing, specPath: 'docs/prd.md' }, /specPath/],
    [{ ...greenfield, specPath: ' ' }, /specPath/],
    [{ ...greenfield, operation: 'fix' }, /operation/],
  ];
  for (const [input, error] of cases) assert.throws(() => buildPlan(input), error);
});

test('the CLI plans only and preserves the request as data', () => {
  const request = 'Agregar CSV\nUsar nombre literal $(echo ejemplo)';
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ ...existing, request }), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), buildPlan({ ...existing, request }));

  const invalid = spawnSync(process.execPath, [script], { input: '{', encoding: 'utf8', timeout: 5000 });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /orchestrate-project/);
});

test('the installed skill can find all built-in agents and workflows in its plan', () => {
  const packageData = require('../../package.json');
  const modules = require('../../manifests/install-modules.json').modules;
  const wiring = fs.readFileSync(path.join(root, 'agent.yaml'), 'utf8').split('\ncommands:')[0];
  assert.ok(packageData.files.includes(`skills/${skill}/`));
  assert.ok(modules.find(module => module.id === 'agentic-patterns').paths.includes(`skills/${skill}`));
  assert.match(wiring, /^  - orchestrate-project$/m);

  const plans = [buildPlan(greenfield), ...['feature', 'fix', 'change', 'refactor'].map(operation =>
    buildPlan({ ...existing, operation, security: true, reviewers: ['react-reviewer'] }))];
  for (const plan of plans) {
    assert.ok(fs.existsSync(path.join(root, 'skills', plan.workflow, 'SKILL.md')), plan.workflow);
    for (const agent of agents(plan)) assert.ok(fs.existsSync(path.join(root, 'agents', agent + '.md')), agent);
  }
});
