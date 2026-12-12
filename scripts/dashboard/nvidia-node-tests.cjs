'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { mkdtempSync, realpathSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT = 24 * 1024;
const SANDBOX_UNAVAILABLE = 'El entorno aislado para pruebas Node no está disponible.';

function sandboxArguments(directory, nodeArguments) {
  return [
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', realpathSync(process.execPath), '/node',
    '--ro-bind', '/usr/bin/prlimit', '/prlimit',
    '--ro-bind-try', '/usr/lib', '/usr/lib', '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/tmp',
    '--ro-bind', directory, '/workspace', '--remount-ro', '/', '--chdir', '/workspace', '--',
    '/prlimit', '--as=3221225472:3221225472', '--cpu=20:20', '--nofile=128:128', '--nproc=64:64', '--core=0:0', '--',
    '/node', '--max-old-space-size=192', ...nodeArguments,
  ];
}

let available;

function nvidiaTestSandboxAvailable() {
  if (available !== undefined) return available;
  if (process.platform !== 'linux') return false;
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ecc-node-sandbox-probe-'));
  try {
    const result = spawnSync('/usr/bin/bwrap', sandboxArguments(directory, ['--version']), {
      shell: false, env: {}, encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 1024,
    });
    available = result.status === 0 && /^v\d+\.\d+\.\d+/.test(result.stdout || '');
    return available;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runIsolatedNodeTests({ directory, paths, signal }) {
  if (process.platform !== 'linux' || signal?.aborted) return Promise.resolve({ exitCode: null, output: SANDBOX_UNAVAILABLE });
  return new Promise(resolve => {
    const args = ['--test', '--test-reporter=tap', ...paths.map(file => `./${file}`)];
    const child = spawn('/usr/bin/bwrap', sandboxArguments(directory, args), {
      shell: false, env: {}, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let size = 0;
    let failure;
    function stop(reason) {
      if (failure) return;
      failure = reason;
      child.kill('SIGKILL');
    }
    const abort = () => stop('Pruebas interrumpidas.');
    const timer = setTimeout(() => stop('Las pruebas excedieron su tiempo asignado.'), TIMEOUT_MS);
    function append(chunk) {
      size += chunk.length;
      if (size <= OUTPUT_LIMIT) chunks.push(chunk);
      else stop('La salida de las pruebas excedió el límite.');
    }
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', () => stop(SANDBOX_UNAVAILABLE));
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const output = Buffer.concat(chunks).toString('utf8').trim();
      resolve({ exitCode: failure ? null : code, output: failure || output });
    });
    if (signal?.aborted) abort();
  });
}

module.exports = { nvidiaTestSandboxAvailable, runIsolatedNodeTests };
