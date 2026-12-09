'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readFileWithSharingRetry, writeFileAtomic } = require('../lib/atomic-write');
const { withStateStoreLock } = require('../lib/state-store/file-lock');
const { exportContinuity, parseBrief, parseContinuity, projectContinuity, resumeConversationId } = require('./project-continuity.cjs');

const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_UPLOAD_FILES = 500;
const FORBIDDEN_PARTS = new Set(['.git', '.agents', '.codex', '.claude', '.ssh', 'node_modules']);
const MODES = new Set(['greenfield', 'existing']);
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function failure(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function object(input, message) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure(400, message);
  return input;
}

function title(value, limit, message) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
    throw failure(400, message);
  }
  return value.trim();
}

function canonical(relativePath) {
  return relativePath.normalize('NFC').toLowerCase();
}

function safePart(part) {
  const lower = part.toLowerCase();
  const hasControl = [...part].some(character => {
    const code = character.codePointAt(0);
    return code < 32 || (code >= 127 && code <= 159);
  });
  return part.length > 0 && part.length <= 255 && part !== '.' && part !== '..'
    && !/[\\<>:"|?*]/.test(part) && !/[ .]$/.test(part) && !hasControl
    && !WINDOWS_RESERVED.test(part) && !FORBIDDEN_PARTS.has(lower);
}

function uploadPath(value) {
  if (typeof value !== 'string' || value.length > 1024) {
    throw failure(400, 'Ruta de archivo inválida.');
  }
  const parts = value.split('/');
  if (parts.length > 40 || !parts.every(safePart)) {
    throw failure(400, 'La ruta contiene un nombre de archivo o carpeta no permitido.');
  }
  return { relativePath: value, parts };
}

function decodeContent(content, remainingBytes) {
  if (typeof content !== 'string' || content.length % 4 !== 0
      || !BASE64.test(content)) {
    throw failure(400, 'El contenido del archivo debe estar codificado en base64.');
  }
  if (content.length > Math.ceil(remainingBytes / 3) * 4) {
    throw failure(400, 'Los archivos superan el límite de 12 MiB por solicitud.');
  }
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length > remainingBytes) {
    throw failure(400, 'Los archivos superan el límite de 12 MiB por solicitud.');
  }
  if (bytes.toString('base64') !== content) {
    throw failure(400, 'El contenido del archivo debe estar codificado en base64.');
  }
  return bytes;
}

function parseUploads(files = []) {
  if (!Array.isArray(files) || files.length > MAX_UPLOAD_FILES) {
    throw failure(400, 'Puedes adjuntar hasta 500 archivos por solicitud.');
  }
  const filePaths = new Set();
  const directories = new Set();
  let remainingBytes = MAX_UPLOAD_BYTES;

  return files.map(entry => {
    object(entry, 'Archivo adjunto inválido.');
    const { relativePath, parts } = uploadPath(entry.path);
    const key = canonical(relativePath);
    const parents = parts.slice(0, -1).map((_, index) => canonical(parts.slice(0, index + 1).join('/')));
    if (filePaths.has(key) || directories.has(key) || parents.some(parent => filePaths.has(parent))) {
      throw failure(400, 'Hay rutas de archivos duplicadas o que colisionan con una carpeta.');
    }
    const bytes = decodeContent(entry.content, remainingBytes);
    remainingBytes -= bytes.length;
    filePaths.add(key);
    for (const directory of parents) directories.add(directory);
    return { relativePath, parts, bytes };
  });
}

function isWithin(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..'
    && !relative.startsWith('..' + path.sep));
}

function processIdentity(pid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || !fields[19]) return null;
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return `${boot}:${fields[19]}`;
  } catch {
    return null;
  }
}

function isProcessAlive(pid, identity) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (identity) return processIdentity(pid) === identity;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function activeJob(owner) {
  return isProcessAlive(owner?.pid, owner?.identity) || isProcessAlive(owner?.childPid, owner?.childIdentity);
}

function existingTarget(value, dataDir) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw failure(400, 'Indica la ruta absoluta de una carpeta local.');
  }
  let target;
  try {
    target = fs.realpathSync(value);
    if (!fs.statSync(target).isDirectory()) throw failure(400, 'Selecciona una carpeta de proyecto.');
  } catch (error) {
    if (error.statusCode) throw error;
    throw failure(400, 'La carpeta de proyecto no existe o no se puede abrir.');
  }
  if (isWithin(dataDir, target) || isWithin(target, dataDir)) {
    throw failure(400, 'La carpeta del proyecto debe estar separada del almacén del dashboard.');
  }
  return target;
}

function readState(stateFile) {
  const stat = fs.lstatSync(stateFile, { throwIfNoEntry: false });
  if (!stat) return { projects: [], conversations: [] };
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid dashboard workspace state file');
  const state = JSON.parse(readFileWithSharingRetry(stateFile, 'utf8'));
  if (!Array.isArray(state.projects) || !Array.isArray(state.conversations)) {
    throw new Error('Invalid dashboard workspace state');
  }
  return state;
}

function requireRecord(records, id, message) {
  const value = records.find(record => record.id === id);
  if (!value) throw failure(404, message);
  return value;
}

function projectRecord(state, id) {
  return requireRecord(state.projects, id, 'Proyecto no encontrado.');
}

function conversationRecord(state, id) {
  return requireRecord(state.conversations, id, 'Conversación no encontrada.');
}

function withHistory(project, conversations) {
  const { brief: _brief, importedContinuity: _importedContinuity, ...visible } = project;
  return {
    ...visible,
    resumeConversationId: resumeConversationId(project, conversations),
    conversations: conversations
      .filter(conversation => conversation.projectId === project.id)
      .reverse()
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .map(({ id, title }) => ({ id, title })),
  };
}

function withContinuity(project, conversations) {
  return { ...withHistory(project, conversations), continuity: projectContinuity(project, conversations) };
}

function replaceProject(state, project) {
  return { ...state, projects: state.projects.map(current => current.id === project.id ? project : current) };
}

function makeConversation(projectId, input) {
  object(input, 'Conversación inválida.');
  const label = input.title === undefined
    ? 'Nueva conversación'
    : title(input.title, 240, 'El título de la conversación debe tener entre 1 y 240 caracteres.');
  return {
    id: randomUUID(), title: label, projectId, messages: [], attachments: [], run: null, busy: false,
    updatedAt: new Date().toISOString(),
  };
}

function makeDirectory(directory, createdDirectories) {
  const parent = path.dirname(directory);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(parent).isDirectory()) throw new Error('Invalid dashboard managed directory');
  fs.mkdirSync(directory, { mode: 0o700 });
  createdDirectories.push(directory);
  return directory;
}

function writeUploads(directory, uploads) {
  return uploads.map(({ relativePath, parts, bytes }) => {
    const absolutePath = path.join(directory, ...parts);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(absolutePath, bytes, { flag: 'wx', mode: 0o600 });
    return { path: relativePath, absolutePath, size: bytes.length };
  });
}

function replaceConversation(state, conversation) {
  return {
    ...state,
    conversations: state.conversations.map(current => current.id === conversation.id ? conversation : current),
  };
}

function writeAttachments(dataDir, uploads, createdDirectories) {
  if (uploads.length === 0) return [];
  const directory = makeDirectory(path.join(dataDir, 'attachments', randomUUID()), createdDirectories);
  return writeUploads(directory, uploads);
}

function createStore({ dataDir }) {
  if (!path.isAbsolute(dataDir)) throw new Error('Dashboard data directory must be an absolute path');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const directory = fs.realpathSync(dataDir);
  const identity = fs.lstatSync(directory);
  const stateFile = path.join(directory, 'workspace.json');

  function validateRoot() {
    const current = fs.lstatSync(directory);
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error('Dashboard data directory changed during use');
    }
  }

  function state() {
    validateRoot();
    return readState(stateFile);
  }

  function update(change) {
    try {
      validateRoot();
      return withStateStoreLock(stateFile, () => {
        const createdDirectories = [];
        try {
          const { next, result } = change(state(), createdDirectories);
          if (next) writeFileAtomic(stateFile, JSON.stringify(next), { validateParent: validateRoot });
          return result;
        } catch (error) {
          for (const created of createdDirectories.reverse()) fs.rmSync(created, { recursive: true, force: true });
          throw error;
        }
      }, { timeoutMs: 250 });
    } catch (error) {
      if (error.code === 'STATE_STORE_BUSY') {
        throw failure(409, 'El espacio de trabajo está ocupado. Vuelve a intentar la operación.');
      }
      throw error;
    }
  }

  function createProject(input) {
    object(input, 'Proyecto inválido.');
    const name = title(input.name, 160, 'El nombre del proyecto debe tener entre 1 y 160 caracteres.');
    if (!MODES.has(input.mode)) throw failure(400, 'Selecciona un modo de proyecto válido.');
    const uploads = parseUploads(input.files);
    const openedTarget = input.target === undefined ? null : existingTarget(input.target, directory);
    if (input.mode === 'existing' && !openedTarget && uploads.length === 0) {
      throw failure(400, 'Abre una carpeta local o importa los archivos del proyecto existente.');
    }

    return update((current, createdDirectories) => {
      const id = randomUUID();
      const target = openedTarget || makeDirectory(path.join(directory, 'projects', id), createdDirectories);
      if (!openedTarget && input.mode === 'existing') writeUploads(target, uploads);
      const attachments = writeAttachments(directory, uploads, createdDirectories);
      const project = { id, name, mode: input.mode, target };
      const conversation = { ...makeConversation(project.id, {}), attachments };
      const next = {
        projects: [...current.projects, project],
        conversations: [...current.conversations, conversation],
      };
      return { next, result: { project: withContinuity(project, next.conversations), conversation } };
    });
  }

  function createConversation(projectId, input = {}) {
    const conversation = makeConversation(projectId, input);
    return update(current => {
      projectRecord(current, projectId);
      const next = { ...current, conversations: [...current.conversations, conversation] };
      return { next, result: conversation };
    });
  }

  function saveConversation(conversation) {
    object(conversation, 'Conversación inválida.');
    return update(current => {
      const previous = conversationRecord(current, conversation.id);
      if (previous.projectId !== conversation.projectId) {
        throw failure(400, 'La conversación pertenece a otro proyecto.');
      }
      return { next: replaceConversation(current, conversation), result: conversation };
    });
  }

  function addAttachments(conversationId, files) {
    return updateConversation(conversationId, conversation => conversation, { files });
  }

  function updateConversation(conversationId, change, { files, exclusiveExecution = false } = {}) {
    const uploads = parseUploads(files);
    return update((current, createdDirectories) => {
      const conversation = conversationRecord(current, conversationId);
      if (exclusiveExecution) {
        const { target } = projectRecord(current, conversation.projectId);
        for (const other of current.conversations) {
          if (other.id === conversationId || !other.run?.approvedAt || !activeJob(other.owner)) continue;
          const otherTarget = projectRecord(current, other.projectId).target;
          if (isWithin(target, otherTarget) || isWithin(otherTarget, target)) {
            throw failure(409, 'Ya hay un plan ejecutándose en una carpeta que se solapa con este proyecto.');
          }
        }
      }
      const uploaded = writeAttachments(directory, uploads, createdDirectories);
      const byPath = new Map(conversation.attachments.map(attachment => [canonical(attachment.path), attachment]));
      for (const attachment of uploaded) byPath.set(canonical(attachment.path), attachment);
      const result = { ...change({ ...conversation, attachments: [...byPath.values()] }), updatedAt: new Date().toISOString() };
      return { next: replaceConversation(current, result), result };
    });
  }

  function saveProjectBrief(id, body) {
    return update(current => {
      const previous = projectRecord(current, id);
      const project = { ...previous, brief: parseBrief(body, previous.target) };
      return { next: replaceProject(current, project), result: withContinuity(project, current.conversations) };
    });
  }

  function exportProjectContinuity(id) {
    const current = state();
    return exportContinuity(projectRecord(current, id), current.conversations);
  }

  function importProjectContinuity(id, snapshot) {
    const { brief, checkpoint, repository } = parseContinuity(snapshot);
    return update(current => {
      const previous = projectRecord(current, id);
      if (!projectContinuity(previous, current.conversations).canImport) {
        throw failure(409, 'Solo puedes importar el contexto en un proyecto sin ficha ni ejecuciones.');
      }
      const project = { ...previous, brief, importedContinuity: { checkpoint, repository } };
      return { next: replaceProject(current, project), result: withContinuity(project, current.conversations) };
    });
  }

  return {
    listProjects() {
      const current = state();
      return current.projects.map(project => withHistory(project, current.conversations));
    },
    getProject(id) {
      const current = state();
      return withContinuity(projectRecord(current, id), current.conversations);
    },
    getConversation(id) {
      return conversationRecord(state(), id);
    },
    createProject,
    createConversation,
    saveConversation,
    saveProjectBrief,
    exportProjectContinuity,
    importProjectContinuity,
    addAttachments,
    updateConversation,
  };
}

module.exports = { createStore, activeJob, processIdentity };
