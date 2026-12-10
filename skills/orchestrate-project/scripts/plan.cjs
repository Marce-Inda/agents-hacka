'use strict';

const { readFileSync } = require('node:fs');
const { isAbsolute } = require('node:path');

const OPERATIONS = {
  feature: {
    workflow: 'orch-add-feature',
    responsibility: 'Write failing tests for the new capability, then implement it.',
  },
  fix: {
    workflow: 'orch-fix-defect',
    responsibility: 'Reproduce the existing defect with a failing test, then fix it.',
  },
  change: {
    workflow: 'orch-change-feature',
    responsibility: 'Update the tests to express the desired behavior, then change the implementation.',
  },
  refactor: {
    workflow: 'orch-refine-code',
    responsibility: 'Lock in existing behavior with tests, then refactor while preserving it.',
  },
};

const SPECIALIST_REVIEWERS = Object.freeze([
  'a11y-architect', 'bengali-reviewer', 'cpp-reviewer', 'csharp-reviewer',
  'database-reviewer', 'django-reviewer', 'fastapi-reviewer', 'flutter-reviewer',
  'fsharp-reviewer', 'go-reviewer', 'healthcare-reviewer', 'java-reviewer',
  'kotlin-reviewer', 'mle-reviewer', 'network-config-reviewer', 'php-reviewer',
  'python-reviewer', 'rag-pipeline-reviewer', 'react-reviewer', 'ruby-reviewer',
  'rust-reviewer', 'swift-reviewer', 'typescript-reviewer', 'vue-reviewer',
]);
const supportedReviewers = new Set(SPECIALIST_REVIEWERS);
const MAX_SLICES = 4;

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validSlice(slice) {
  return slice && nonEmptyText(slice.title) && slice.title.trim().length <= 160 &&
    Array.isArray(slice.criteria) && slice.criteria.length > 0 && slice.criteria.length <= 4 &&
    slice.criteria.every(value => nonEmptyText(value) && value.trim().length <= 500);
}

function validateIntake(intake) {
  if (!intake || typeof intake !== 'object' || Array.isArray(intake)) {
    throw new Error('intake must be a JSON object');
  }
  const { mode, operation, request, target, specPath, architecture, reviewers, security, slices } = intake;
  if (mode !== 'greenfield' && mode !== 'existing') {
    throw new Error('mode must be greenfield or existing');
  }
  if (!nonEmptyText(request)) throw new Error('request must contain text');
  if (!nonEmptyText(target) || !isAbsolute(target)) {
    throw new Error('target must be an absolute workspace path');
  }
  const validOperation = typeof operation === 'string' && Object.hasOwn(OPERATIONS, operation);
  if (mode === 'existing' ? !validOperation : operation !== undefined) {
    throw new Error('operation must be feature, fix, change or refactor in existing mode only');
  }
  if (specPath !== undefined && (mode !== 'greenfield' || !nonEmptyText(specPath))) {
    throw new Error('specPath must be a non-empty path in greenfield mode only');
  }
  if (architecture !== undefined && typeof architecture !== 'boolean') {
    throw new Error('architecture must be a boolean');
  }
  if (security !== undefined && typeof security !== 'boolean') {
    throw new Error('security must be a boolean');
  }
  if (reviewers !== undefined &&
      (!Array.isArray(reviewers) || reviewers.some(agent => !supportedReviewers.has(agent)))) {
    throw new Error('reviewers must list supported specialist agents');
  }
  if (slices !== undefined &&
      (mode !== 'greenfield' || !Array.isArray(slices) || slices.length < 1 || slices.length > MAX_SLICES ||
        !slices.every(validSlice) || new Set(slices.map(slice => slice.title.trim().toLowerCase())).size !== slices.length)) {
    throw new Error('slices must list one to four distinct greenfield deliveries with verifiable criteria');
  }
}

function step(agent, responsibility) {
  return { agent, responsibility };
}

function buildPlan(intake) {
  validateIntake(intake);
  const { mode, request, target, operation, specPath, architecture = false, reviewers = [], security = false, slices } = intake;
  const greenfield = mode === 'greenfield';
  const planning = greenfield
    ? [
        step('planner', specPath
          ? 'Turn the existing specification into ordered slices with acceptance criteria.'
          : 'Turn the idea into a scoped specification and order slices with acceptance criteria.'),
        step('architect', 'Choose the system structure, interfaces and dependencies for the first slice.'),
      ]
    : [
        step('code-explorer', 'Trace affected execution paths, dependencies and tests in the repository.'),
        step('planner', 'Break the request down into ordered changes with acceptance criteria and verification.'),
        ...(architecture ? [step('code-architect', 'Resolve structural choices using repository conventions.')] : []),
      ];
  const defaultImplementation = greenfield
    ? 'Scaffold and test the first end-to-end slice, then build the remaining approved slices test-first.'
    : OPERATIONS[operation].responsibility;
  const implementation = slices ? slices.map(({ title, criteria }) => ({
    ...step('tdd-guide', `Implementa y verifica solo esta entrega: ${title.trim()}. Respeta las entregas ya verificadas.`),
    title: title.trim(),
    criteria: criteria.map(criterion => criterion.trim()),
  })) : [step('tdd-guide', defaultImplementation)];
  const review = [
    step('code-reviewer', 'Review the changes and verify the approved acceptance criteria.'),
    ...[...new Set(reviewers)].map(agent => step(agent, 'Review the changed surface using its specialist criteria.')),
    ...(security ? [step('security-reviewer', 'Review the sensitive boundaries and verify relevant protections.')] : []),
  ];

  return {
    mode,
    request,
    target,
    workflow: greenfield ? 'orch-build-mvp' : OPERATIONS[operation].workflow,
    ...(specPath === undefined ? {} : { specPath }),
    steps: [...planning, ...implementation, ...review],
  };
}

if (require.main === module) {
  try {
    const input = readFileSync(0, 'utf8');
    let intake;
    try {
      intake = JSON.parse(input);
    } catch {
      throw new Error('expected a JSON object on stdin');
    }
    process.stdout.write(JSON.stringify(buildPlan(intake), null, 2) + '\n');
  } catch (error) {
    process.stderr.write(`orchestrate-project: ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { buildPlan, SPECIALIST_REVIEWERS };
