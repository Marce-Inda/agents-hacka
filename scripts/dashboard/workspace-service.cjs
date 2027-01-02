'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { buildPlan } = require('../../skills/orchestrate-project/scripts/plan.cjs');
const { activeJob, processIdentity } = require('./workspace-store.cjs');
const { captureWorkspace, compareWorkspaces } = require('./workspace-baseline.cjs');

const MAX_EVENTS = 100;
const MAX_MESSAGES = 200;
const MAX_REQUEST = 16000;
const PROVIDERS = ['nvidia', 'openrouter', 'local', 'local-strong'];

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

function recordUsage(target, { provider, phase }) {
  if (!PROVIDERS.includes(provider) || !['started', 'failed'].includes(phase)) return target;
  const usage = target.usage ?? {};
  const count = usage[provider] ?? { requests: 0, failed: 0 };
  const counter = phase === 'started' ? 'requests' : 'failed';
  return { ...target, usage: { ...usage, [provider]: { ...count, [counter]: count[counter] + 1 } } };
}

function totalUsage(run) {
  const observed = [run.usage, ...run.steps.map(step => step.usage)];
  return Object.fromEntries(PROVIDERS.flatMap(provider => {
    const entries = observed.map(usage => usage?.[provider]).filter(Boolean);
    return entries.length ? [[provider, entries.reduce((total, entry) => ({
      requests: total.requests + entry.requests, failed: total.failed + entry.failed,
    }), { requests: 0, failed: 0 })]] : [];
  }));
}

function recordRunEvent(run, value) {
  return value.kind === 'model-request' ? recordUsage(run, value) : { ...run, events: appendEvent(run.events, value) };
}

function recordStepEvent(step, value) {
  if (value.kind === 'model-request') return recordUsage(step, value);
  const next = { ...step, events: appendEvent(step.events, value) };
  if (value.kind !== 'model' || typeof value.model !== 'string') return next;
  const { model } = value;
  const provider = value.provider ?? 'nvidia';
  const validModel = provider === 'nvidia' ? /^nvidia\/[a-z0-9.-]{1,100}$/.test(model)
    : provider === 'openrouter' ? /^[a-z0-9.-]{1,64}\/[a-z0-9.-]{1,100}:free$/.test(model)
    : (provider === 'local' || provider === 'local-strong') && /^[a-zA-Z0-9._:/-]{1,120}$/.test(model);
  if (!validModel) return next;
  return {
    ...next,
    plannedModel: step.plannedModel || model,
    plannedProvider: step.plannedProvider || (step.plannedModel ? 'nvidia' : provider),
    model, modelProvider: provider,
  };
}

function message(role, text) {
  return { role, text, at: now() };
}

function withMessage(conversation, role, text) {
  return { ...conversation, messages: [...conversation.messages, message(role, text)].slice(-MAX_MESSAGES) };
}

function publicRun(run) {
  if (!run) return null;
  const { context: _context, writeBaseline: _writeBaseline, startWriteBaseline: _startWriteBaseline,
    writeVerificationFingerprint: _writeVerificationFingerprint, usage: intakeUsage,
    reviewFingerprint: _reviewFingerprint,
    resumedStep: _resumedStep, ...visible } = run;
  const total = run.steps.length;
  const completed = run.steps.filter(step => step.status === 'completed').length;
  return {
    ...visible,
    ...(intakeUsage ? { intakeUsage } : {}),
    ...(intakeUsage || run.steps.some(step => step.usage) ? { usage: totalUsage(run) } : {}),
    progress: { completed, total, percent: total ? Math.floor(completed * 100 / total) : null },
  };
}

function storedBaseline(stepId, before) {
  return { stepId, complete: before.complete, files: [...before.files] };
}

function workspaceFingerprint(snapshot) {
  const files = [...snapshot.files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify([snapshot.complete, files])).digest('hex');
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
    responsibility: step.title ? step.responsibility : descriptions.get(step.agent) || step.responsibility,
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

  function interruptedJobs(id, current) {
    const anotherOwnerIsActive = job => job?.instance !== owner.instance && activeJob(job);
    const interrupted = current.busy && !jobs.has(jobKey(id, 'main')) && !anotherOwnerIsActive(current.owner);
    const interruptedChat = current.chatBusy && !jobs.has(jobKey(id, 'chat')) && !anotherOwnerIsActive(current.chatOwner);
    return { interrupted, interruptedChat };
  }

  function observeWorkspace(target, baseline, startBaseline = baseline) {
    try {
      const snapshot = capture(target);
      const compare = recorded => compareWorkspaces({
        files: new Map(recorded?.files || []), complete: recorded?.complete === true,
      }, snapshot);
      const changes = compare(baseline);
      return { changes, combined: startBaseline === baseline ? changes : compare(startBaseline),
        reviewFingerprint: workspaceFingerprint(snapshot), complete: snapshot.complete };
    } catch {
      const changes = { complete: false, total: 0, files: [] };
      return { changes, combined: changes, reviewFingerprint: null, complete: false };
    }
  }

  function activeWrite(run) {
    return run.steps.find(step => step.agent === 'tdd-guide' && ['running', 'blocked'].includes(step.status));
  }

  function writeStillVerified(target, run) {
    const active = activeWrite(run);
    // The expected tree during a write is its own baseline plus any partial edits.
    if (active && run.writeBaseline?.stepId === active.id) return true;
    if (!run.steps.some(step => step.agent === 'tdd-guide' && step.status === 'completed')) return true;
    const { complete, reviewFingerprint } = observeWorkspace(target);
    return complete && reviewFingerprint === run.writeVerificationFingerprint;
  }

  function interruptedRun(current, target, reason) {
    if (!['planning', 'running'].includes(current.status) || (current.status === 'running' && !current.approvedAt)) return blockRun(current, reason);
    if (!writeStillVerified(target, current)) {
      return blockRun(current, 'No se pudo confirmar que los archivos sigan iguales a la última implementación verificada. Prepara un plan nuevo para revisar el estado actual.');
    }
    const writer = activeWrite(current);
    const run = blockRun(current, reason);
    if (!writer) return { ...run, resume: { requiresReview: false } };
    const { changes, combined, reviewFingerprint } = observeWorkspace(target, current.writeBaseline, current.startWriteBaseline);
    return {
      ...updateStep(run, writer.id, step => ({ ...step, changes })),
      changes: combined,
      reviewFingerprint: changes.complete ? reviewFingerprint : null,
      resume: { requiresReview: true, reviewId: randomUUID(), changes },
    };
  }

  function recover(id, current) {
    const { interrupted, interruptedChat } = interruptedJobs(id, current);
    if (!interrupted && !interruptedChat) return current;
    const reason = 'El servidor se reinició durante la tarea.';
    const resumed = {
      ...current,
      busy: interrupted ? false : current.busy,
      chatBusy: interruptedChat ? false : current.chatBusy,
      owner: interrupted ? null : current.owner,
      chatOwner: interruptedChat ? null : current.chatOwner,
      run: interrupted && current.run
        ? interruptedRun(current.run, store.getProject(current.projectId).target, reason) : current.run,
    };
    return interruptedChat ? withMessage(resumed, 'system', reason) : resumed;
  }

  function getRecord(id) {
    const current = store.getConversation(id);
    const { interrupted, interruptedChat } = interruptedJobs(id, current);
    return interrupted || interruptedChat ? update(id, value => recover(id, value)) : current;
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
      onEvent: value => updateRun(id, run => recordRunEvent(run, value)),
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
      ...(project.mode === 'greenfield' && intake.slices?.length ? { slices: intake.slices } : {}),
    });
    update(id, current => ({
      ...current,
      run: {
        ...current.run, workflow: selected.workflow, summary: intake.summary.slice(0, 5000),
        criteria: intake.criteria.slice(0, 20).map(item => item.slice(0, 1000)),
        steps: proposedSteps(selected, Array.isArray(intake.assignments) ? intake.assignments : []),
      },
    }));
    await finishPlanning(project, id);
  }

  async function finishPlanning(project, id) {
    for (const item of store.getConversation(id).run.steps) {
      if (item.agent === 'tdd-guide') break;
      if (item.status === 'queued') await executeStep(project, id, item);
    }
    update(id, current => withMessage({
      ...current, busy: false, owner: null,
      run: { ...current.run, status: 'awaiting_approval' },
    }, 'assistant', current.run.summary));
  }

  async function executeStep(project, id, item, before) {
    const conversation = updateRun(id, run => {
      const updated = updateStep(run, item.id, step => ({
        ...step, status: 'running', startedAt: now(),
        events: appendEvent(step.events, { kind: 'started', text: 'Hito iniciado.' }),
      }));
      if (!before) return updated;
      const writeBaseline = run.writeBaseline?.stepId === item.id ? run.writeBaseline : storedBaseline(item.id, before);
      return { ...updated, writeBaseline, startWriteBaseline: run.startWriteBaseline ?? writeBaseline };
    });
    const { run } = conversation;
    const step = run.steps.find(value => value.id === item.id);
    const result = await runtime.execute({
      project, conversation: { ...conversation, ...run.context }, run, step,
      canRetryWritable: () => {
        if (!before?.complete) return false;
        try {
          const changes = compareWorkspaces(before, capture(project.target));
          return changes.complete && changes.total === 0;
        } catch {
          return false;
        }
      },
      onSpawn: pid => update(id, current => ({
        ...current, owner: { ...owner, childPid: pid, childIdentity: processIdentity(pid) },
      })),
      onEvent: value => updateRun(id, current => updateStep(current, item.id, step => recordStepEvent(step, value))),
    });
    if (result?.verified !== true || typeof result.text !== 'string' || !result.text.trim()) {
      throw new Error(result?.text || 'El agente no aportó evidencia de verificación.');
    }
    const observation = before ? observeWorkspace(project.target, run.writeBaseline, run.startWriteBaseline) : null;
    updateRun(id, current => {
      const completed = updateStep(current, item.id, value => ({
        ...value, status: 'completed', finishedAt: now(), result: result.text.slice(0, 12000),
        ...(observation ? { changes: observation.changes } : {}),
        events: appendEvent(value.events, { kind: 'verified', text: 'Hito verificado.' }),
      }));
      return observation ? {
        ...withWriteChanges(completed, observation.combined),
        writeVerificationFingerprint: observation.complete ? observation.reviewFingerprint : null,
      } : completed;
    });
  }

  function withWriteChanges(run, changes) {
    const { writeBaseline: _writeBaseline, resumedStep: _resumedStep, ...visible } = run;
    return {
      ...visible, changes,
      events: appendEvent(visible.events, { kind: 'file',
        text: `${changes.total} archivos con cambios detectados${changes.complete ? '' : ' en una comprobación parcial'}.` }),
    };
  }

  async function executePlan(project, id, approved) {
    for (const item of approved.steps.filter(step => step.status === 'queued')) {
      const before = item.agent === 'tdd-guide' ? capture(project.target) : null;
      try {
        await executeStep(project, id, item, before);
      } catch (error) {
        try {
          if (before && error?.retryableProviderFailure !== true) {
            updateRun(id, run => withWriteChanges(run, observeWorkspace(project.target, run.writeBaseline, run.startWriteBaseline).combined));
          }
        } catch {
          // Preserve the execution failure if a partial snapshot could not be recorded.
        }
        throw error;
      }
    }
    update(id, current => {
      const { startWriteBaseline: _startWriteBaseline, ...run } = current.run;
      return withMessage({
        ...current, busy: false, owner: null, run: { ...run, status: 'completed', finishedAt: now() },
      }, 'assistant', 'Se completaron y verificaron todos los hitos del plan.');
    });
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
        ? [archiveRun(conversation.run), ...(conversation.previousRuns || [])].slice(0, 8)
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
    startRun(id, project, () => preparePlan(project, pending, text.trim()));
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
    startRun(id, project, () => executePlan(project, id, pending.run));
    return publicConversation(pending);
  }

  function archiveRun(run) {
    const { writeBaseline: _writeBaseline, startWriteBaseline: _startWriteBaseline,
      writeVerificationFingerprint: _writeVerificationFingerprint, reviewFingerprint: _reviewFingerprint,
      resume: _resume, resumedStep: _resumedStep, ...archived } = run;
    return archived;
  }

  function startRun(id, project, task) {
    startJob(id, 'main', task, error => {
      const reason = runtimeError(error);
      update(id, value => ({
        ...value, busy: false, owner: null,
        run: error?.retryableProviderFailure === true
          ? interruptedRun(value.run, project.target, reason) : blockRun(value.run, reason),
      }));
    });
  }

  function resume(id, { runId, reviewedChanges, reviewId }) {
    const current = getRecord(id);
    const project = store.getProject(current.projectId);
    const pending = update(id, conversation => {
      const { run } = conversation;
      if (!run?.resume || run.id !== runId || run.status !== 'blocked' || conversation.busy) {
        throw httpError(409, 'La ejecución indicada no está disponible para reanudar.');
      }
      if (!writeStillVerified(project.target, run)) {
        const { resume: _resume, ...retained } = run;
        return { ...conversation, run: blockRun(retained, 'Los archivos ya no coinciden con la implementación verificada. Prepara un plan nuevo.') };
      }
      if (run.resume.requiresReview) {
        if (reviewedChanges !== true) throw httpError(409, 'Revisa los cambios parciales antes de continuar.');
        if (reviewId !== run.resume.reviewId) throw httpError(409, 'La revisión está desactualizada. Vuelve a revisar los cambios.');
        const { changes, combined, reviewFingerprint } = observeWorkspace(project.target, run.writeBaseline, run.startWriteBaseline);
        if (!changes.complete || !reviewFingerprint || reviewFingerprint !== run.reviewFingerprint) {
          const writer = activeWrite(run);
          const observedRun = writer ? updateStep(run, writer.id, step => ({ ...step, changes })) : run;
          return { ...conversation, run: { ...observedRun, changes: combined,
            reviewFingerprint: changes.complete ? reviewFingerprint : null,
            resume: { ...run.resume, reviewId: randomUUID(), changes } } };
        }
      }
      const { resume: _resume, reviewFingerprint: _reviewFingerprint, error: _error, ...retained } = run;
      const interruptedWrite = run.steps.find(step => step.status === 'blocked' && step.agent === 'tdd-guide');
      const active = {
        ...retained, status: run.approvedAt ? 'running' : 'planning', finishedAt: null,
        ...(interruptedWrite ? { resumedStep: interruptedWrite.id } : {}),
        events: appendEvent(run.events, { kind: 'resumed', text: 'Se reanuda desde el hito pendiente.' }),
        steps: run.steps.map(step => step.status === 'blocked' ? { ...step, status: 'queued', finishedAt: null } : step),
      };
      return { ...conversation, run: active, busy: true, owner };
    }, { exclusiveExecution: Boolean(current.run?.approvedAt) });
    if (!pending.busy) {
      if (!pending.run.resume) throw httpError(409, pending.run.error);
      if (!pending.run.reviewFingerprint) {
        throw httpError(409, 'No se pudo comprobar toda la carpeta desde el punto guardado. Revisa el estado o prepara un plan nuevo.');
      }
      throw httpError(409, 'Los archivos cambiaron desde la última revisión. Revisa los cambios actualizados.');
    }
    const { run } = pending;
    if (run.approvedAt) startRun(id, project, () => executePlan(project, id, run));
    else if (run.steps.length) startRun(id, project, () => finishPlanning(project, id));
    else startRun(id, project, () => preparePlan(project, { ...pending, ...run.context }, run.request));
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
    saveProjectBrief: (id, body) => store.saveProjectBrief(id, body),
    exportProjectContinuity: id => store.exportProjectContinuity(id),
    importProjectContinuity: (id, body) => store.importProjectContinuity(id, body),
    postMessage,
    approve,
    resume,
  };
}

module.exports = { createWorkspaceService };
