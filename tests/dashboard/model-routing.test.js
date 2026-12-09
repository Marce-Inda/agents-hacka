'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MODEL_IDS, modelRoute, providerFailure } = require('../../scripts/dashboard/model-routing.cjs');

const { lightning, super: superModel, ultra } = MODEL_IDS;

test('uses the lightweight route for chat, intake, exploration and bounded review', () => {
  for (const task of [
    { kind: 'chat' },
    { kind: 'intake' },
    { kind: 'step', step: { agent: 'code-explorer' } },
    { kind: 'step', step: { agent: 'code-reviewer' }, run: { changes: { total: 1, complete: true } } },
  ]) assert.deepEqual(modelRoute(task), [lightning, superModel, ultra]);
});

test('routes broader reviews, planning and implementation to higher-capability models', () => {
  for (const task of [
    { kind: 'intake', projectMode: 'greenfield' },
    { kind: 'chat', hasAttachments: true },
    { kind: 'step', step: { agent: 'tdd-guide' } },
    { kind: 'step', step: { agent: 'planner' } },
    { kind: 'step', step: { agent: 'code-reviewer' }, run: { changes: { total: 15, complete: true } } },
    { kind: 'step', step: { agent: 'code-reviewer' }, run: { changes: { total: 1, complete: false } } },
    { kind: 'step', step: { agent: 'code-reviewer' }, run: { changes: { total: 1, complete: true }, steps: [{ agent: 'security-reviewer' }] } },
  ]) assert.deepEqual(modelRoute(task), [superModel, ultra]);
});

test('keeps image assignments on a vision model', () => {
  assert.deepEqual(modelRoute({ kind: 'step', step: { agent: 'architect' }, requiresVision: true }), [superModel]);
});

test('prioritizes the strongest route for security and architecture', () => {
  for (const agent of ['security-reviewer', 'architect', 'code-architect']) {
    assert.deepEqual(modelRoute({ kind: 'step', step: { agent } }), [ultra, superModel]);
  }
});

test('classifies provider diagnostics without retrying account-wide or local failures', () => {
  const failures = new Map([
    ['HTTP 429 Too Many Requests', 'rate_limit'],
    ['429', 'rate_limit'],
    ['HTTP 429 account quota exceeded', 'shared_quota'],
    ['You have hit your usage limit.', 'shared_quota'],
    ['usage_limit_reached', 'shared_quota'],
    ['HTTP 429 shared quota exceeded', 'shared_quota'],
    ['HTTP 429 insufficient_quota', 'shared_quota'],
    ['unexpected status 503 Service Unavailable', 'unavailable'],
    ['{"status_code":502}', 'unavailable'],
    ['HTTP 404 model_not_found', 'unavailable'],
    ['HTTP 404 Page not found', null],
    ['HTTP 401 Invalid API key', 'authentication'],
    ['HTTP 403 Forbidden', 'authentication'],
    ['The number of criteria 503 is invalid', null],
    ['Could not start Codex CLI', null],
  ]);
  for (const [diagnostic, reason] of failures) assert.equal(providerFailure(diagnostic), reason, diagnostic);
});
