'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { nvidiaTestSandboxAvailable, runIsolatedNodeTests } = require('./nvidia-node-tests.cjs');

const FILE_LIMIT = 48 * 1024;
const SNAPSHOT_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_ENTRIES = 250;
const LIST_ENTRIES = 80;
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const BLOCKED_NAMES = /^(?:node_modules|vendor|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?)$|\.(?:env|pem|key|p12|pfx|kdbx)$/i;
const SECRET_CONTENT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:nvapi-[\w-]{12,}|sk-(?:proj-)?[\w-]{20,}|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|xox[baprs]-[\w-]{20,})\b/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function validName(name) {
  return /^[\p{L}\p{N}_][\p{L}\p{N}._ -]{0,119}$/u.test(name) && !BLOCKED_NAMES.test(name);
}

function segments(value, allowRoot = false) {
  if (allowRoot && (value === undefined || value === '' || value === '.')) return [];
  const parts = typeof value === 'string' && value.length <= 480 ? value.split('/') : [];
  if (!parts.length || parts.length > 12 || !parts.every(validName)) throw new ToolError('Ruta de proyecto inválida.');
  return parts;
}

class ToolError extends Error {}

function fileAt(fd, name) {
  return `/proc/self/fd/${fd}/${name}`;
}

function withDirectory(root, parts, visit, create = false) {
  let fd = fs.openSync(root, DIR_FLAGS);
  try {
    for (const part of parts) {
      const next = fileAt(fd, part);
      if (create) {
        try { fs.mkdirSync(next, { mode: 0o700 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const child = fs.openSync(next, DIR_FLAGS);
      fs.closeSync(fd);
      fd = child;
    }
    return visit(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function digest(content) {
  return createHash('sha256').update(content).digest('hex');
}

function decode(buffer) {
  const content = decoder.decode(buffer);
  if (content.includes('\0') || SECRET_CONTENT.test(content)) throw new ToolError('El archivo no es texto de proyecto permitido.');
  return content;
}

function readAt(fd, name) {
  const file = fs.openSync(fileAt(fd, name), FILE_FLAGS);
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > FILE_LIMIT) throw new ToolError('El archivo no es texto de proyecto permitido.');
    const buffer = Buffer.alloc(FILE_LIMIT + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = fs.readSync(file, buffer, total, buffer.length - total, null);
      if (!count) break;
      total += count;
    }
    if (total > FILE_LIMIT) throw new ToolError('El archivo excede el tamaño permitido.');
    const bytes = buffer.subarray(0, total);
    return { content: decode(bytes), sha256: digest(bytes), mode: stat.mode & 0o700 };
  } finally {
    fs.closeSync(file);
  }
}

function writeAt(fd, name, content, expectedSha256) {
  let current;
  try { current = readAt(fd, name); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (current?.sha256 !== expectedSha256) throw new ToolError('El archivo cambió. Léelo de nuevo antes de reemplazarlo.');

  const target = fileAt(fd, name);
  const temporary = fileAt(fd, `.ecc-write-${randomUUID()}`);
  const file = fs.openSync(temporary, 'wx', current?.mode ?? 0o600);
  try {
    try { fs.writeFileSync(file, content); }
    finally { fs.closeSync(file); }
    if (current) {
      if (readAt(fd, name).sha256 !== expectedSha256) throw new ToolError('El archivo cambió antes de guardarse.');
      fs.renameSync(temporary, target);
    } else fs.linkSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return digest(content);
}

function scan(fd, visit) {
  const directory = fs.opendirSync(`/proc/self/fd/${fd}`);
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (visit(entry) === false) break;
    }
  } finally {
    directory.closeSync();
  }
}

function listAt(fd, prefix) {
  const entries = [];
  let seen = 0;
  scan(fd, entry => {
    seen++;
    if (validName(entry.name) && (entry.isDirectory() || entry.isFile())) {
      const stat = fs.lstatSync(fileAt(fd, entry.name));
      if (stat.isDirectory() || (stat.isFile() && stat.nlink === 1)) {
        entries.push({ path: [...prefix, entry.name].join('/'), type: stat.isDirectory() ? 'directory' : 'file' });
      }
    }
    return seen < LIST_ENTRIES;
  });
  return { entries: entries.sort((first, second) => first.path.localeCompare(second.path)), truncated: seen >= LIST_ENTRIES };
}

function copySnapshot(root, directory, signal) {
  let count = 0;
  let bytes = 0;
  function copy(parts) {
    withDirectory(root, parts, fd => scan(fd, entry => {
      signal?.throwIfAborted();
      if (++count > SNAPSHOT_ENTRIES) throw new ToolError('El proyecto supera el tamaño de la copia de verificación.');
      if (!validName(entry.name)) return;
      const child = [...parts, entry.name];
      const destination = path.join(directory, ...child);
      if (entry.isDirectory() && child.length < 12) {
        fs.mkdirSync(destination);
        copy(child);
      } else if (entry.isFile()) {
        let content;
        try { ({ content } = readAt(fd, entry.name)); }
        catch (error) {
          if (error instanceof ToolError || error instanceof TypeError || ['ELOOP', 'ENOENT'].includes(error.code)) return;
          throw error;
        }
        bytes += Buffer.byteLength(content);
        if (bytes > SNAPSHOT_BYTES) throw new ToolError('El proyecto supera el tamaño de la copia de verificación.');
        fs.writeFileSync(destination, content, { mode: 0o600 });
      }
    }));
  }
  copy([]);
}

function tool(name, description, properties, required) {
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

const STRING = { type: 'string' };
const READ_TOOLS = [
  tool('list_files', 'Lista una carpeta del proyecto. Omite path para listar la raíz.', { path: STRING }, []),
  tool('read_file', 'Lee un archivo de texto y devuelve su SHA-256.', { path: STRING }, ['path']),
];
const WRITE_TOOLS = [
  tool('write_file', 'Crea un archivo de texto o reemplázalo con el SHA-256 obtenido al leerlo. Envía su contenido completo.',
    { path: STRING, content: STRING, expectedSha256: STRING }, ['path', 'content']),
  tool('run_node_tests', 'Ejecuta rutas explícitas de pruebas .test.js, .test.cjs o .test.mjs con node:test en aislamiento.',
    { paths: { type: 'array', items: STRING, minItems: 1, maxItems: 8 } }, ['paths']),
];

function testPaths(value) {
  if (!Array.isArray(value) || !value.length || value.length > 8) throw new ToolError('Indica entre una y ocho rutas de pruebas Node.');
  return value.map(item => {
    const parts = segments(item);
    if (!/\.test\.(?:js|cjs|mjs)$/.test(parts.at(-1))) throw new ToolError('Solo se aceptan rutas de archivos .test.js, .test.cjs y .test.mjs.');
    return parts.join('/');
  });
}

function createNvidiaTools({ project, writable, onEvent = () => {}, testNode = runIsolatedNodeTests }) {
  const root = path.resolve(project.target);
  const definitions = writable ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS;
  let edited = false;
  let verified = false;

  async function runTests(args, signal) {
    const paths = testPaths(args.paths);
    verified = false;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-node-tests-'));
    try {
      copySnapshot(root, directory, signal);
      if (paths.some(file => !fs.existsSync(path.join(directory, file)))) throw new ToolError('No se encontró una prueba de texto permitida.');
      const { exitCode, output } = await testNode({ directory, paths, signal });
      verified = exitCode === 0 && /^# tests [1-9]\d*\s*$/m.test(output);
      const label = verified ? 'Pruebas Node verificadas en aislamiento.' : 'No se pudo verificar la ejecución de las pruebas Node.';
      onEvent({ kind: 'test', text: label, exitCode });
      return { ok: verified, exitCode, output: SECRET_CONTENT.test(output) ? '[salida con credenciales omitida]' : output };
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  async function run(name, args, signal) {
    try {
      signal?.throwIfAborted();
      const definition = definitions.find(item => item.function.name === name);
      if (!definition) throw new ToolError('Herramienta no disponible en esta fase.');
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(key => !Object.hasOwn(definition.function.parameters.properties, key))) throw new ToolError('Argumentos inválidos.');
      if (['write_file', 'run_node_tests'].includes(name) && testNode === runIsolatedNodeTests && !nvidiaTestSandboxAvailable()) {
        throw new ToolError('El entorno aislado para pruebas Node no está disponible.');
      }
      if (name === 'list_files') {
        const parts = segments(args.path, true);
        return { ok: true, ...withDirectory(root, parts, fd => listAt(fd, parts)) };
      }
      if (name === 'run_node_tests') return await runTests(args, signal);

      const parts = segments(args.path);
      const filename = parts.pop();
      if (name === 'read_file') {
        const { content, sha256 } = withDirectory(root, parts, fd => readAt(fd, filename));
        return { ok: true, content, sha256 };
      }
      if (typeof args.content !== 'string' || Buffer.byteLength(args.content) > FILE_LIMIT ||
          (args.expectedSha256 !== undefined && !/^[a-f\d]{64}$/.test(args.expectedSha256))) throw new ToolError('Contenido o SHA-256 inválido.');
      decode(Buffer.from(args.content));
      edited = true;
      verified = false;
      const sha256 = withDirectory(root, parts, fd => writeAt(fd, filename, args.content, args.expectedSha256), args.expectedSha256 === undefined);
      onEvent({ kind: 'file', text: `Archivo de proyecto guardado: ${args.path}.` });
      return { ok: true, sha256 };
    } catch (error) {
      return { ok: false, error: error instanceof ToolError ? error.message : 'La operación de proyecto no está disponible.' };
    }
  }

  return { definitions, run, toolActivity: () => edited, verificationSucceeded: () => verified };
}

module.exports = { createNvidiaTools };
