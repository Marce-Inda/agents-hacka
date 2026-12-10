'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const RUN_STATUSES = new Set(['planning', 'awaiting_approval', 'running', 'blocked', 'completed']);
const STEP_STATUSES = new Set(['queued', 'running', 'blocked', 'completed']);
const MAX_STEPS = 20;
const MAX_RECENT = 12;
const MAX_CHANGES = 24;
const MAX_BRIEF_LIST = 20;
const MAX_BRIEF_ITEM = 400;
const SNAPSHOT_VERSION = 1;
const IDENTIFIER = /^[\w-]{1,80}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const CHANGE_KIND = new Set(['added', 'modified', 'deleted']);

function badInput(message = 'La copia de continuidad es inválida.') {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function portableText(value, limit, localPath) {
  if (typeof value !== 'string') return '';
  const clean = localPath ? value.replaceAll(localPath, '[ruta local]') : value;
  return clean
    .replace(/\b(?:nvapi-|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/gi, '[redactado]')
    .replace(/\bhttps?:\/\/[^/\s@]+@/gi, 'https://[redactado]@')
    .replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redactado]')
    .replace(/\b([\w-]*(?:key|token|password|secret))\s*[=:]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1=[redactado]')
    .replace(/(^|[\s=(`"'])((?:[A-Za-z]:[\\/]|\/(?!api(?:\b|\/)))[^\s`"'<>|]+)(?=$|[\s`"'<>|])/gm, '$1[ruta local]')
    .trim().slice(0, limit);
}

function briefText(value, limit, label, localPath) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.trim().length > limit) {
    throw badInput(`${label} admite hasta ${limit} caracteres.`);
  }
  return portableText(value, limit, localPath);
}

function briefList(value, label, localPath) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_BRIEF_LIST) {
    throw badInput(`${label} admite hasta ${MAX_BRIEF_LIST} elementos.`);
  }
  return [...new Set(value.map(item => briefText(item, MAX_BRIEF_ITEM, label, localPath)).filter(Boolean))];
}

function deadlineDate(value) {
  if (value === undefined || value === '') return '';
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw badInput('La fecha de entrega debe ser una fecha válida.');
  }
  return value;
}

function parseBrief(value, localPath) {
  if (!isObject(value)) throw badInput('La ficha del proyecto es inválida.');
  return {
    objective: briefText(value.objective, 4000, 'El objetivo', localPath),
    demo: briefText(value.demo, 2000, 'La demo', localPath),
    deadline: deadlineDate(value.deadline),
    decisions: briefList(value.decisions, 'Las decisiones', localPath),
    mustHave: briefList(value.mustHave, 'Los imprescindibles', localPath),
    niceToHave: briefList(value.niceToHave, 'Los opcionales', localPath),
  };
}

function id(value) {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : null;
}

function asList(value, limit) {
  return Array.isArray(value) ? value.slice(0, limit) : [];
}

function relativeFile(value) {
  if (typeof value !== 'string' || value.length > 300 || portableText(value, 300) !== value) return null;
  if ([...value].some(character => {
    const code = character.codePointAt(0);
    return code < 32 || (code >= 127 && code <= 159);
  })) return null;
  const segments = value.split('/');
  return segments.every(part => part && part !== '.' && part !== '..' && !/[\\:]/.test(part) &&
    !/^(?:\.env(?:\.|$)|\.git$|\.aws$|\.ssh$)|(?:secret|credential|password|\.(?:pem|key)$)/i.test(part)) ? value : null;
}

function partialChanges(value) {
  if (!isObject(value) || !Number.isSafeInteger(value.total) || value.total < 0) return null;
  const files = asList(value.files, MAX_CHANGES).flatMap(entry => {
    const filename = relativeFile(entry?.path);
    return filename && CHANGE_KIND.has(entry.kind) ? [{ path: filename, kind: entry.kind }] : [];
  });
  return { complete: value.complete === true, total: value.total, files };
}

function projectStep(value, imported, localPath) {
  if (!id(value?.agent) || !STEP_STATUSES.has(value.status)) return null;
  const status = imported && value.status === 'running' ? 'blocked' : value.status;
  return {
    id: id(value.id), agent: value.agent, responsibility: portableText(value.responsibility, 750, localPath), status,
    result: portableText(value.result, 900, localPath),
    ...deliveryFields(value, localPath),
  };
}

function deliveryFields(value, localPath) {
  const title = portableText(value.title, 120, localPath);
  const criteria = asList(value.criteria, 4).map(item => portableText(item, 500, localPath)).filter(Boolean);
  return { ...(title ? { title } : {}), ...(criteria.length ? { criteria } : {}) };
}

function timestamp(value) {
  if (typeof value !== 'string' || value.length > 32) return '';
  const time = Date.parse(value);
  return Number.isNaN(time) ? '' : new Date(time).toISOString();
}

function checkpointFields(value, imported = false, localPath) {
  if (!isObject(value) || !RUN_STATUSES.has(value.status)) return null;
  const status = imported && value.status !== 'completed' ? 'blocked' : value.status;
  const steps = asList(value.steps, MAX_STEPS).map(step => projectStep(step, imported, localPath)).filter(Boolean);
  const next = steps.find(step => step.status !== 'completed');
  const recentVerified = asList(value.recentVerified, MAX_RECENT).flatMap(entry => {
    if (!id(entry?.agent)) return [];
    return [{
      agent: entry.agent, responsibility: portableText(entry.responsibility, 500, localPath),
      result: portableText(entry.result, 500, localPath),
      runId: imported ? null : id(entry.runId), conversationId: imported ? null : id(entry.conversationId),
      ...deliveryFields(entry, localPath),
    }];
  });
  return {
    conversationId: imported ? null : id(value.conversationId),
    runId: imported ? null : id(value.runId),
    status, imported,
    summary: portableText(value.summary, 1800, localPath),
    error: portableText(value.error, 1000, localPath),
    updatedAt: timestamp(value.updatedAt),
    steps, recentVerified,
    next: next ? { id: next.id, agent: next.agent, responsibility: next.responsibility, status: next.status,
      ...deliveryFields(next, localPath) } : null,
    partial: partialChanges(value.partial),
    requiresReview: value.requiresReview === true || (imported && value.status === 'running'),
  };
}

function runsForProject(project, conversations, includePrevious = true) {
  return conversations.filter(item => item.projectId === project.id)
    .flatMap(item => [item.run, ...(includePrevious ? asList(item.previousRuns, 8) : [])].flatMap(run => RUN_STATUSES.has(run?.status) ? [{
      run, conversationId: item.id, isCurrent: run === item.run,
      updatedAt: timestamp(run.finishedAt || run.startedAt || item.updatedAt),
    }] : []))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function unfinishedRun(entry) {
  return entry.isCurrent && entry.run.status !== 'completed';
}

function resumeConversationId(project, conversations) {
  return runsForProject(project, conversations, false).find(unfinishedRun)?.conversationId || null;
}

function containsBrief(brief) {
  return Object.values(brief).some(value => value.length > 0);
}

function projectContinuity(project, conversations) {
  const brief = parseBrief(project.brief || {}, project.target);
  const runs = runsForProject(project, conversations);
  const current = runs.find(unfinishedRun) || runs[0];
  const earlier = runs.filter(entry => entry !== current);
  const imported = project.importedContinuity;
  const recentVerified = earlier.slice(0, MAX_RECENT).flatMap(({ run, conversationId }) =>
    asList(run.steps, MAX_STEPS).filter(step => step?.status === 'completed')
      .map(step => ({ ...step, runId: run.id, conversationId }))
  ).slice(0, MAX_RECENT);
  if (current && imported?.checkpoint) {
    const oldSteps = imported.checkpoint.steps.filter(step => step.status === 'completed');
    recentVerified.push(...oldSteps, ...imported.checkpoint.recentVerified);
  }
  const checkpoint = current ? checkpointFields({
    conversationId: current.conversationId, runId: current.run.id,
    status: current.run.status, summary: current.run.summary, error: current.run.error, updatedAt: current.updatedAt,
    steps: current.run.steps, partial: current.run.changes, requiresReview: current.run.resume?.requiresReview,
    recentVerified,
  }, false, project.target) : imported?.checkpoint || null;
  return {
    brief, checkpoint, canImport: !current && !imported && !containsBrief(brief),
    ...(imported?.repository ? { repository: imported.repository } : {}),
  };
}

function repositoryFields(source) {
  if (typeof source?.commit !== 'string' || !COMMIT.test(source.commit)) return null;
  const branch = typeof source.branch === 'string' && /^[a-z0-9][a-z0-9_./-]{0,127}$/i.test(source.branch)
    && !source.branch.includes('..') && portableText(source.branch, 128) === source.branch ? source.branch : '';
  return { commit: source.commit, ...(branch ? { branch } : {}) };
}

function gitRead(directory, args) {
  const env = Object.fromEntries(['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR'].flatMap(name =>
    process.env[name] ? [[name, process.env[name]]] : []));
  const result = spawnSync('git', ['--no-optional-locks', '-C', directory, ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 600, maxBuffer: 8192,
  });
  return result.status === 0 ? result.stdout.trim() : '';
}

function projectRepository(target) {
  if (!target || path.relative(target, gitRead(target, ['rev-parse', '--show-toplevel']) || '.') !== '') return null;
  return repositoryFields({
    commit: gitRead(target, ['rev-parse', '--verify', 'HEAD']),
    branch: gitRead(target, ['symbolic-ref', '--short', 'HEAD']),
  });
}

function exportContinuity(project, conversations) {
  const { brief, checkpoint, repository } = projectContinuity(project, conversations);
  const current = projectRepository(project.target) || repository;
  return {
    version: SNAPSHOT_VERSION, projectName: portableText(project.name, 160, project.target), brief, checkpoint,
    ...(current ? { repository: current } : {}),
  };
}

function parseContinuity(snapshot) {
  if (!isObject(snapshot) || snapshot.version !== SNAPSHOT_VERSION || typeof snapshot.projectName !== 'string' ||
      !isObject(snapshot.brief) || (snapshot.checkpoint !== null && !isObject(snapshot.checkpoint))) throw badInput();
  const brief = parseBrief(snapshot.brief);
  const checkpoint = checkpointFields(snapshot.checkpoint, true);
  if (snapshot.checkpoint && !checkpoint) throw badInput();
  const repository = repositoryFields(snapshot.repository);
  return { brief, checkpoint, repository };
}

module.exports = { exportContinuity, parseBrief, parseContinuity, projectContinuity, resumeConversationId };
