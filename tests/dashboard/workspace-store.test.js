'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const { createStore, activeJob, processIdentity } = require('../../scripts/dashboard/workspace-store.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-dashboard-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  return { root, dataDir, store: createStore({ dataDir }) };
}

const upload = (path, text = 'contenido') => ({ path, content: Buffer.from(text).toString('base64') });
const status = statusCode => error => error.statusCode === statusCode;

test('persists projects, chat history and current work across store instances', t => {
  const { dataDir, store } = fixture(t);
  assert.deepEqual(store.listProjects(), []);
  const { project, conversation } = store.createProject({ name: ' Nuevo ', mode: 'greenfield' });
  assert.equal(project.name, 'Nuevo');
  assert.equal(project.mode, 'greenfield');
  assert.ok(fs.statSync(project.target).isDirectory());
  assert.ok(project.target.startsWith(fs.realpathSync(dataDir) + path.sep));
  assert.equal(conversation.projectId, project.id);
  assert.deepEqual(conversation.messages, []);
  assert.deepEqual(conversation.attachments, []);
  assert.equal(conversation.run, null);
  assert.equal(conversation.busy, false);

  const messages = [{ role: 'user', text: 'Implementa la portada' }];
  const run = { id: 'run-123', status: 'awaiting_approval' };
  store.saveConversation({ ...conversation, title: 'Portada', messages, run });
  const next = store.createConversation(project.id, { title: 'Reportes' });
  const resumed = createStore({ dataDir });

  assert.deepEqual(resumed.getConversation(conversation.id).messages, messages);
  assert.deepEqual(resumed.getConversation(conversation.id).run, run);
  assert.deepEqual(resumed.getProject(project.id).conversations, [
    { id: next.id, title: 'Reportes' }, { id: conversation.id, title: 'Portada' }
  ]);
  assert.equal(resumed.listProjects().length, 1);
  assert.throws(() => resumed.getProject('../unauthorized'), status(404));
  assert.throws(() => resumed.getConversation('missing'), status(404));
  assert.throws(() => resumed.createConversation('missing', {}), status(404));
  assert.throws(() => resumed.saveConversation({ ...next, projectId: 'other' }), status(400));
});

test('rebuilds a bounded project checkpoint in a new chat after reopening the store', t => {
  const { dataDir, store } = fixture(t);
  const { project, conversation } = store.createProject({ name: 'Hackatón', mode: 'greenfield' });
  store.saveProjectBrief(project.id, {
    objective: 'Coordinar voluntarios', deadline: '2026-12-10', demo: 'Asignar un turno',
    decisions: ['Mantener SQLite'], mustHave: ['Turnos'], niceToHave: ['Exportar CSV'],
  });
  store.saveConversation({
    ...conversation,
    run: {
      id: 'run-demo', status: 'blocked', summary: 'Crear turnos', error: 'Se interrumpió la edición',
      startedAt: '2026-12-09T09:30:00Z', finishedAt: '2026-12-09T10:00:00Z',
      steps: [
        { id: '1', agent: 'planner', status: 'completed', result: 'Plan verificado' },
        { id: '2', agent: 'tdd-guide', status: 'blocked', title: 'Formulario de turnos',
          criteria: ['Asigna un turno'], responsibility: 'Crear formulario' },
        { id: '3', agent: 'code-reviewer', status: 'queued' },
      ],
      changes: { complete: true, total: 1, files: [{ path: 'src/form.js', kind: 'modified' }] },
    },
  });
  const reopened = createStore({ dataDir });
  reopened.createConversation(project.id);
  const { brief, checkpoint, canImport } = reopened.getProject(project.id).continuity;
  assert.equal(brief.objective, 'Coordinar voluntarios');
  assert.deepEqual(brief.mustHave, ['Turnos']);
  assert.equal(checkpoint.conversationId, conversation.id);
  assert.equal(checkpoint.steps[0].result, 'Plan verificado');
  assert.equal(checkpoint.next.agent, 'tdd-guide');
  assert.equal(checkpoint.next.title, 'Formulario de turnos');
  assert.deepEqual(checkpoint.next.criteria, ['Asigna un turno']);
  assert.deepEqual(checkpoint.partial.files, [{ path: 'src/form.js', kind: 'modified' }]);
  assert.equal(canImport, false);
  assert.equal(reopened.listProjects()[0].resumeConversationId, conversation.id);
  assert.equal(Object.hasOwn(reopened.listProjects()[0], 'continuity'), false);
  const resumed = reopened.createConversation(project.id);
  reopened.saveConversation({
    ...resumed, run: { id: 'second-run', status: 'planning', startedAt: '2026-12-09T11:00:00Z', steps: [] },
  });
  const next = reopened.getProject(project.id).continuity.checkpoint;
  assert.equal(next.conversationId, resumed.id);
  assert.deepEqual(next.recentVerified, [{
    agent: 'planner', result: 'Plan verificado', responsibility: '', runId: 'run-demo',
    conversationId: conversation.id,
  }]);
});

test('exports a restricted snapshot and imports it as evidence without creating runnable work', t => {
  const { store } = fixture(t);
  const source = store.createProject({ name: 'Principal', mode: 'greenfield', files: [upload('test.md', 'private attachment')] });
  const destination = store.createProject({ name: 'Otro equipo', mode: 'greenfield' });
  const secret = 'nvapi-ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  store.saveProjectBrief(source.project.id, {
    objective: 'Demo funcional', decisions: ['OPENROUTER_API_KEY=' + secret], mustHave: ['Verifica GET /api/reports'],
  });
  store.saveConversation({
    ...source.conversation,
    messages: [{ role: 'user', text: 'private chat' }],
    run: {
      id: 'run-from-other-machine', status: 'running', summary: 'Abrió ' + source.project.target,
      context: { absolutePath: source.project.target, privateData: 'run secret details' },
      writeBaseline: { files: [['.env', 'private fingerprint']] },
      steps: [{ id: 'editing', agent: 'tdd-guide', title: 'Formulario', criteria: ['Valida un turno'],
        status: 'running', result: 'token=' + secret }],
    },
  });
  const portable = store.exportProjectContinuity(source.project.id);
  assert.equal(portable.version, 1);
  const serialized = JSON.stringify(portable);
  for (const value of [source.project.target, secret, 'private attachment', 'private chat', 'run secret details', 'private fingerprint']) {
    assert.equal(serialized.includes(value), false, value);
  }
  const loaded = store.importProjectContinuity(destination.project.id, JSON.parse(serialized));
  assert.equal(loaded.continuity.brief.objective, 'Demo funcional');
  assert.deepEqual(loaded.continuity.brief.mustHave, ['Verifica GET /api/reports']);
  assert.equal(loaded.continuity.checkpoint.imported, true);
  assert.equal(loaded.continuity.checkpoint.conversationId, null);
  assert.equal(loaded.continuity.checkpoint.next.title, 'Formulario');
  assert.deepEqual(loaded.continuity.checkpoint.next.criteria, ['Valida un turno']);
  assert.equal(loaded.continuity.checkpoint.runId, null);
  assert.equal(loaded.continuity.checkpoint.status, 'blocked');
  assert.equal(store.getConversation(destination.conversation.id).run, null);
  assert.throws(() => store.importProjectContinuity(destination.project.id, portable), status(409));
  assert.throws(() => store.importProjectContinuity(source.project.id, portable), status(409));
});

test('rejects corrupt project brief input and unsupported backup versions atomically', t => {
  const { store } = fixture(t);
  const { project } = store.createProject({ name: 'Prueba', mode: 'greenfield' });
  assert.throws(() => store.saveProjectBrief(project.id, { deadline: '2026-02-31' }), status(400));
  assert.throws(() => store.saveProjectBrief(project.id, { decisions: 'incorrecto' }), status(400));
  assert.throws(() => store.importProjectContinuity(project.id, { version: 9 }), status(400));
  assert.equal(store.getProject(project.id).continuity.canImport, true);
});

test('exports sanitized repository identity and preserves it across environments', {
  skip: spawnSync('git', ['--version'], { stdio: 'ignore' }).status !== 0,
}, t => {
  const { store } = fixture(t);
  const { project } = store.createProject({ name: 'Entrega', mode: 'greenfield' });
  const git = (...args) => execFileSync('git', ['-C', project.target, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'demo');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Inicio');
  const commit = git('rev-parse', 'HEAD');
  const snapshot = store.exportProjectContinuity(project.id);
  assert.deepEqual(snapshot.repository, { commit, branch: 'demo' });
  const { project: restored } = store.createProject({ name: 'Copia', mode: 'greenfield' });
  store.importProjectContinuity(restored.id, snapshot);
  assert.deepEqual(store.exportProjectContinuity(restored.id).repository, snapshot.repository);
  git('checkout', '-b', 'secret/nvapi-ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.deepEqual(store.exportProjectContinuity(project.id).repository, { commit });
});

test('attaches files to new work without writing them to the project and replaces path references immutably', t => {
  const { store } = fixture(t);
  const { project, conversation } = store.createProject({
    name: 'Diseño', mode: 'greenfield', files: [upload('docs/especificación.md', 'original')]
  });
  assert.equal(fs.existsSync(path.join(project.target, 'docs')), false);
  const [original] = conversation.attachments;
  assert.equal(original.path, 'docs/especificación.md');
  assert.equal(fs.readFileSync(original.absolutePath, 'utf8'), 'original');

  const updated = store.addAttachments(conversation.id, [upload(original.path, 'revisado'), upload('vacío.txt', '')]);
  assert.deepEqual(updated.attachments.map(attachment => attachment.path), [original.path, 'vacío.txt']);
  assert.equal(fs.readFileSync(updated.attachments[0].absolutePath, 'utf8'), 'revisado');
  assert.equal(fs.readFileSync(original.absolutePath, 'utf8'), 'original');
  assert.equal(fs.statSync(updated.attachments[1].absolutePath).size, 0);
  assert.deepEqual(store.addAttachments(conversation.id, []).attachments, updated.attachments);
});

test('opens local projects without overwriting them and imports an independent folder copy when no target is supplied', t => {
  const { root, store } = fixture(t);
  const target = path.join(root, 'local');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'index.js'), 'local source');
  const linked = store.createProject({
    name: 'Local', mode: 'existing', target, files: [upload('index.js', 'attached copy')]
  });
  assert.equal(linked.project.target, fs.realpathSync(target));
  assert.equal(fs.readFileSync(path.join(target, 'index.js'), 'utf8'), 'local source');
  assert.equal(fs.readFileSync(linked.conversation.attachments[0].absolutePath, 'utf8'), 'attached copy');

  const imported = store.createProject({
    name: 'Importado', mode: 'existing', files: [upload('src/main.js', 'imported source'), upload('.gitignore')]
  });
  assert.equal(fs.readFileSync(path.join(imported.project.target, 'src/main.js'), 'utf8'), 'imported source');
  fs.writeFileSync(path.join(imported.project.target, 'src/main.js'), 'edited');
  assert.equal(fs.readFileSync(imported.conversation.attachments[0].absolutePath, 'utf8'), 'imported source');
});

test('validates projects and refuses unsafe external workspace targets', t => {
  const { root, dataDir, store } = fixture(t);
  const normal = { name: 'Prueba', mode: 'existing' };
  const file = path.join(root, 'file.txt');
  fs.writeFileSync(file, '');
  for (const input of [
    null, { ...normal, name: '   ' }, { ...normal, name: 'a'.repeat(161) },
    { ...normal, mode: 'invalid' }, normal, { ...normal, target: 'relative' },
    { ...normal, target: file }, { ...normal, target: path.join(root, 'missing') },
    { ...normal, target: dataDir }, { ...normal, target: root }, { ...normal, files: {} },
  ]) assert.throws(() => store.createProject(input), status(400), JSON.stringify(input));

  assert.deepEqual(store.listProjects(), []);
});

test('rejects unsafe upload paths, encoded data and conflicting entries atomically', t => {
  const { store } = fixture(t);
  const { conversation } = store.createProject({ name: 'Prueba', mode: 'greenfield' });
  for (const files of [
    '[bad files]', [null], [upload('/file')], [upload('../outside.txt')],
    [upload('docs/../outside.txt')], [upload('docs\\outside.txt')],
    [upload('docs//outside.txt')], [upload('docs/.')], [upload('docs/.git/config')],
    [upload('.agents/config')], [upload('.codex/config')], [upload('.claude/config')],
    [upload('docs/aux.txt')], [upload('docs/trailing.')], [upload('docs/hidden\x00')],
    [{ path: 'file', content: '!!!!' }], [{ path: 'file', content: 'Zh==' }],
    [upload('docs/file'), upload('DOCS/FILE')], [upload('docs/file'), upload('docs')],
    [upload('docs'), upload('docs/file')],
    Array.from({ length: 501 }, (_, i) => upload(`dir/${i}`)),
    [upload('large', 'x'.repeat(12 * 1024 * 1024 + 1))],
  ]) assert.throws(() => store.addAttachments(conversation.id, files), status(400));

  assert.deepEqual(store.getConversation(conversation.id).attachments, []);
});

test('refuses managed-directory links and leaves existing data unchanged', t => {
  const { root, dataDir, store } = fixture(t);
  const destination = path.join(root, 'external');
  fs.mkdirSync(destination);
  const directoryType = process.platform === 'win32' ? 'junction' : 'dir';
  const projects = path.join(dataDir, 'projects');
  fs.symlinkSync(destination, projects, directoryType);
  assert.throws(() => store.createProject({ name: 'Prueba', mode: 'greenfield' }), /managed directory/i);
  assert.deepEqual(fs.readdirSync(destination), []);
  assert.deepEqual(store.listProjects(), []);

  fs.unlinkSync(projects);
  const { conversation } = store.createProject({ name: 'Contexto', mode: 'greenfield' });
  fs.symlinkSync(destination, path.join(dataDir, 'attachments'), directoryType);
  assert.throws(() => store.addAttachments(conversation.id, [upload('doc.txt')]), /managed directory/i);
  assert.deepEqual(fs.readdirSync(destination), []);
  assert.deepEqual(store.getConversation(conversation.id).attachments, []);
});

test('rejects a concurrent write before publishing state', t => {
  const { dataDir, store } = fixture(t);
  const lock = path.join(dataDir, 'workspace.json.ecc-state.lock');
  fs.writeFileSync(lock, '');
  assert.throws(() => store.createProject({ name: 'Prueba', mode: 'greenfield' }), status(409));
  assert.deepEqual(store.listProjects(), []);
  fs.unlinkSync(lock);
  assert.equal(store.createProject({ name: 'Prueba', mode: 'greenfield' }).project.name, 'Prueba');
});

test('reserves overlapping project folders across store instances until the active run releases its owner', t => {
  const { root, dataDir, store } = fixture(t);
  const target = path.join(root, 'project');
  const nested = path.join(target, 'component');
  fs.mkdirSync(nested, { recursive: true });
  const imported = store.createProject({ name: 'Repository', mode: 'existing', target });
  const subset = store.createProject({ name: 'Component', mode: 'existing', target: nested });
  const another = createStore({ dataDir });
  const markActive = conversation => ({
    ...conversation, busy: true, owner: { pid: process.pid, instance: 'fixture' },
    run: { status: 'running', approvedAt: '2026-10-01T00:00:00Z' },
  });
  store.updateConversation(imported.conversation.id, markActive, { exclusiveExecution: true });
  assert.throws(() => another.updateConversation(subset.conversation.id, markActive, { exclusiveExecution: true }), status(409));
  store.updateConversation(imported.conversation.id, conversation => ({ ...conversation, owner: null, busy: false }));
  assert.equal(another.updateConversation(subset.conversation.id, markActive, { exclusiveExecution: true }).busy, true);
});

test('a reused PID does not represent the original dashboard process on hosts with start identities', {
  skip: process.platform !== 'linux',
}, () => {
  const identity = processIdentity(process.pid);
  assert.ok(identity);
  assert.equal(activeJob({ pid: process.pid, identity }), true);
  assert.equal(activeJob({ pid: process.pid, identity: 'different-start-time' }), false);
});
