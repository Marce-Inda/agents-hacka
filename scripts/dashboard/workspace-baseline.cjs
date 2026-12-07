'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const IGNORED = new Set(['.git', '.ssh', '.aws', '.kube', 'node_modules', 'coverage', '.venv', '__pycache__']);
const MAX_REPORTED_FILES = 200;

function ignored(name) {
  return IGNORED.has(name.toLowerCase()) || /^\.env(?:\.|$)|\.(?:pem|key)$/i.test(name);
}

function captureWorkspace(target, { maxEntries = 2500, maxBytes = 48 * 1024 * 1024 } = {}) {
  const files = new Map();
  const pending = [target];
  let count = 0;
  let bytes = 0;
  let complete = true;
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (ignored(entry.name)) continue;
      if (++count > maxEntries) return { files, complete: false };
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(filename);
      if (!entry.isFile()) continue;
      const stat = fs.statSync(filename);
      if (bytes + stat.size > maxBytes) {
        complete = false;
        continue;
      }
      const data = fs.readFileSync(filename);
      bytes += data.length;
      const relative = path.relative(target, filename).split(path.sep).join('/');
      files.set(relative, createHash('sha256').update(data).digest('hex'));
    }
  }
  return { files, complete };
}

function compareWorkspaces(before, after) {
  const candidates = [...new Set([...before.files.keys(), ...after.files.keys()])].sort();
  const complete = before.complete && after.complete;
  const changes = candidates.flatMap(path => {
    const previous = before.files.get(path);
    const current = after.files.get(path);
    if (previous === current || (!complete && (!previous || !current))) return [];
    return [{ path, kind: !previous ? 'added' : !current ? 'deleted' : 'modified' }];
  });
  return { complete, total: changes.length, files: changes.slice(0, MAX_REPORTED_FILES) };
}

module.exports = { captureWorkspace, compareWorkspaces };
