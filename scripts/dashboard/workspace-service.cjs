'use strict';

const { randomUUID } = require('node:crypto');
const { buildPlan } = require('../../skills/orchestrate-project/scripts/plan.cjs');
const { activeJob, processIdentity } = require('./workspace-store.cjs');
const { captureWorkspace, compareWorkspaces } = require('./workspace-baseline.cjs');

const MAX_EVENTS = 100;
const MAX_MESSAGES = 200;
const MAX_REQUEST = 16000;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function now() {
  return new Date().toISOString();
}

function event(kind, text) {
  return { kind: String(kind || 'activity').slice(0, 40), text: String(text || '').slice(0, 1200), at: now() };
}

function appendEvent(events = [], value) {
  return [...events, event(value.kind, value.text)].slice(-MAX_EVENTS);
}

function message(role, text) {
  return { role, text, at: now() };
}

function withMessage(conversation, role, text) {
  return { ...conversation, messages: [...conversation.messages, message(role, text)].slice(-MAX_MESSAGES) };
}

function publicRun(run) {
  if (!run) return null;
  const { context, ...visible } = run;
  const total = run.steps.length;
  const completed = run.steps.filter(step => step.status === 'completed').length;
  return { ...visible, progress: { completed, total, percent: total ? Math.floor(completed * 100 / total) : null } };
}

function publicConversation(conversation) {
  const { owner, chatOwner, ...visible } = conversation;
  return {
    ...visible,
    busy: Boolean(conversation.busy || conversation.chatBusy),
    chatBusy: Boolean(conversation.chatBusy),
    attachments: conversation.attachments.map(({ path }) => ({ path })),
    run: publicRun(conversation.run),
    previousRuns: (conversation.previousRuns || []).map(publicRun),
  };
}

function updateStep(run, stepId, update) {
  return { ...run, steps: run.steps.map(step => step.id === stepId ? update(step) : step) };
}

function blockRun(run, reason) {
  const at = now();
  return {
    ...run, status: 'blocked', error: reason, finishedAt: at,
    events: appendEvent(run.events, { kind: 'blocked', text: reason }),
    steps: run.steps.map(step => step.status === 'running' ? {
      ...step, status: 'blocked', finishedAt: at,
      events: appendEvent(step.events, { kind: 'blocked', text: reason }),
    } : step),
  };
}

function proposedSteps(plan, assignments = []) {
  const descriptions = new Map(assignments
    .filter(item => typeof item?.agent === 'string' && typeof item.responsibility === 'string' && item.responsibility.trim())
    .map(({ agent, responsibility }) => [agent, responsibility.trim().slice(0, 1200)]));
  return plan.steps.map((step, index) => ({
    ...step, id: String(index + 1), status: 'queued', dependsOn: index ? [String(index)] : [],
    responsibility: descriptions.get(step.agent) || step.responsibility,
    startedAt: null, finishedAt: null, events: [],
  }));
}

function runtimeError(error) {
  return String(error?.message || 'La ejecución se interrumpió.').slice(0, 1200);
}

function createWorkspaceService({ store, runtime, capture = captureWorkspace, reportError = () => {} }) {
  const jobs = new Map();
  const owner = { pid: process.pid, identity: processIdentity(process.pid), instance: randomUUID() };

  function update(id, transform, options) {
    return store.updateConversation(id, transform, options);
  }

  function updateRun(id, transform) {
    return update(id, current => ({ ...current, run: transform(current.run) }));
  }

  function jobKey(id, kind) {
    return `${id}:${kind}`;
  }

  function recover(id, current) {
    const anotherOwnerIsActive = job => job?.instance !== owner.instance && activeJob(job);
    const interrupted = current.busy && !jobs.has(jobKey(id, 'main')) && !anotherOwnerIsActive(current.owner);
    const interruptedChat = current.chatBusy && !jobs.has(jobKey(id, 'chat')) && !anotherOwnerIsActive(current.chatOwner);
    if (!interrupted && !interruptedChat) return current;
    const reason = 'El servidor se reinició durante la tarea.';
    const resumed = {
      ...current,
      busy: interrupted ? false : current.busy,
      chatBusy: interruptedChat ? false : current.chatBusy,
      owner: interrupted ? null : current.owner,
      chatOwner: interruptedChat ? null : current.chatOwner,
      run: interrupted && current.run ? blockRun(current.run, reason) : current.run,
    };
    return interruptedChat ? withMessage(resumed, 'system', reason) : resumed;
  }

  function getRecord(id) {
    const current = store.getConversation(id);
    const recovered = recover(id, current);
    return recovered === current ? current : update(id, value => recover(id, value));
  }

  function startJob(id, kind, task, onError) {
    const key = jobKey(id, kind);
    jobs.set(key, true);
    Promise.resolve().then(task).catch(onError).catch(reportError).finally(() => jobs.delete(key));
  }

  async function preparePlan(project, conversation, text) {
    const id = conversation.id;
    const intake = await runtime.intake({
      project, conversation, text,
      onEvent: value => updateRun(id, run => ({ ...run, events: appendEvent(run.events, value) })),
    });
    if (typeof intake?.summary !== 'string' || !intake.summary.trim() ||
        !Array.isArray(intake.criteria) || !intake.criteria.length ||
        intake.criteria.some(criterion => typeof criterion !== 'string' || !criterion.trim())) {
      throw new Error('El orquestador no devolvió un objetivo y criterios verificables.');
    }
    const selected = buildPlan({
      mode: project.mode, target: project.target, request: text,
      operation: project.mode === 'existing' ? intake.operation : undefined,
      architecture: intake.architecture, reviewers: intake.reviewers, security: intake.security,
    });
    update(id, current => ({
      ...current,
      run: {
        ...current.run, workflow: selected.workflow, summary: intake.summary.slice(0, 5000),
        criteria: intake.criteria.slice(0, 20).map(item => item.slice(0, 1000)),
        steps: proposedSteps(selected, Array.isArray(intake.assignments) ? intake.assignments : []),
      },
    }));
    for (const item of store.getConversation(id).run.steps) {
      if (item.agent === 'tdd-guide') break;
      await executeStep(project, id, item);
    }
    update(id, current => withMessage({
      ...current, busy: false, owner: null,
      run: { ...current.run, status: 'awaiting_approval' },
    }, 'assistant', current.run.summary));
  }

  async function executeStep(project, id, item) {
    const conversation = updateRun(id, run => updateStep(run, item.id, step => ({
      ...step, status: 'running', startedAt: now(),
      events: appendEvent(step.events, { kind: 'started', text: 'Hito iniciado.' }),
    })));
    const { run } = conversation;
    const step = run.steps.find(value => value.id === item.id);
    const result = await runtime.execute({
      project, conversation: { ...conversation, ...run.context }, run, step,
      onSpawn: pid => update(id, current => ({
        ...current, owner: { ...owner, childPid: pid, childIdentity: processIdentity(pid) },
      })),
      onEvent: value => updateRun(id, current => updateStep(current, item.id, valueStep => ({
        ...valueStep, events: appendEvent(valueStep.events, value),
      }))),
    });
    if (result?.verified !== true || typeof result.text !== 'string' || !result.text.trim()) {
      throw new Error(result?.text || 'El agente no aportó evidencia de verificación.');
    }
    updateRun(id, current => updateStep(current, item.id, value => ({
      ...value, status: 'completed', finishedAt: now(), result: result.text.slice(0, 12000),
      events: appendEvent(value.events, { kind: 'verified', text: 'Hito verificado.' }),
    })));
  }

  async function executePlan(project, id, approved) {
    for (const item of approved.steps.filter(step => step.status === 'queued')) {
      const before = item.agent === 'tdd-guide' ? capture(project.target) : null;
      await executeStep(project, id, item);
      if (before) {
        const changes = compareWorkspaces(before, capture(project.target));
        updateRun(id, run => ({
          ...run, changes,
          events: appendEvent(run.events, { kind: 'file',
            text: `${changes.total} archivos con cambios detectados${changes.complete ? '' : ' en una comprobación parcial'}.` }),
        }));
      }
    }
    update(id, current => withMessage({
      ...current, busy: false, owner: null,
      run: { ...current.run, status: 'completed', finishedAt: now() },
    }, 'assistant', 'Se completaron y verificaron todos los hitos del plan.'));
  }

  function postMessage(id, body) {
    const { text, kind, files } = body;
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_REQUEST || !['plan', 'chat'].includes(kind)) {
      throw httpError(400, 'Escribe un pedido válido de hasta 16.000 caracteres.');
    }
    const project = store.getProject(getRecord(id).projectId);
    const pending = update(id, current => {
      if ((kind === 'plan' && current.busy) || (kind === 'chat' && current.chatBusy)) {
        throw httpError(409, 'Ya hay una solicitud de este tipo en curso.');
      }
      const conversation = withMessage({
        ...current, title: current.messages.length === 0 && current.title === 'Nueva conversación'
          ? text.trim().replace(/\s+/g, ' ').slice(0, 90) : current.title,
      }, 'user', text.trim());
      if (kind === 'chat') return { ...conversation, chatBusy: true, chatOwner: owner };
      const previousRuns = conversation.run
        ? [conversation.run, ...(conversation.previousRuns || [])].slice(0, 8)
        : conversation.previousRuns || [];
      const run = {
        id: randomUUID(), status: 'planning', request: text.trim(), summary: '', criteria: [], workflow: null,
        startedAt: now(), finishedAt: null, steps: [], events: [event('planning', 'Analizando el pedido y su contexto.')],
        context: { messages: conversation.messages.slice(-30), attachments: conversation.attachments },
      };
      return { ...conversation, run, previousRuns, busy: true, owner };
    }, { files });
    if (kind === 'chat') {
      startJob(id, 'chat', async () => {
        const reply = await runtime.chat({ project, conversation: pending, text: text.trim(), onEvent: () => {} });
        update(id, value => withMessage({ ...value, chatBusy: false, chatOwner: null }, 'assistant', reply));
      }, error => update(id, value => withMessage({ ...value, chatBusy: false, chatOwner: null }, 'system', runtimeError(error))));
      return publicConversation(pending);
    }
    startJob(id, 'main', () => preparePlan(project, pending, text.trim()), error => {
      update(id, value => ({ ...value, busy: false, owner: null, run: blockRun(value.run, runtimeError(error)) }));
    });
    return publicConversation(pending);
  }

  function approve(id, { runId }) {
    const project = store.getProject(getRecord(id).projectId);
    const pending = update(id, conversation => {
      const { run } = conversation;
      if (!run || run.id !== runId || run.status !== 'awaiting_approval' || conversation.busy) {
        throw httpError(409, 'El plan indicado no está pendiente de aprobación.');
      }
      const approved = {
        ...run, status: 'running', approvedAt: now(),
        events: appendEvent(run.events, { kind: 'approved', text: 'Plan aprobado. Comienza la ejecución.' }),
      };
      return { ...conversation, run: approved, busy: true, owner };
    }, { exclusiveExecution: true });
    startJob(id, 'main', () => executePlan(project, id, pending.run), error => {
      update(id, value => ({ ...value, busy: false, owner: null, run: blockRun(value.run, runtimeError(error)) }));
    });
    return publicConversation(pending);
  }

  return {
    list: () => ({ projects: store.listProjects(), runtime: runtime.status() }),
    getConversation(id) {
      const conversation = getRecord(id);
      return { conversation: publicConversation(conversation), project: store.getProject(conversation.projectId) };
    },
    createProject(body) {
      const { project, conversation } = store.createProject(body);
      return { project, conversation: publicConversation(conversation) };
    },
    createConversation(projectId, body) {
      return publicConversation(store.createConversation(projectId, body));
    },
    postMessage,
    approve,
  };
}

module.exports = { createWorkspaceService };
