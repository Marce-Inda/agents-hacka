import {
  createAttachments, createComposer, createFilePicker, createLanding, createMessage, createProjectContinuity, createRunView, createSetup, element,
} from './workspace-ui.js';

const byId = id => document.getElementById(id);
const ui = Object.fromEntries([
  'main', 'layout', 'history', 'history-content', 'history-toggle', 'chat', 'chat-toggle',
  'chat-form', 'chat-messages', 'chat-input', 'chat-files', 'theme-toggle', 'runtime', 'notice', 'notice-message',
].map(id => [id, byId(id)]));
const chatFiles = createFilePicker();

const mobile = matchMedia('(max-width: 690px)');
const memory = {
  projects: [], runtime: null, conversation: null, project: null,
  historyOpen: !mobile.matches, chatOpen: false, selection: 0, requestId: 0,
  handledRequest: 0, poll: null, currentView: null, savedSnapshot: null, pendingAction: false,
  stepPreferences: new Map(),
};
const pathFor = (group, id) => '/api/workspace/' + group + '/' + encodeURIComponent(id);
const running = conversation => ['planning', 'running'].includes(conversation?.run?.status);
const chatBusy = conversation => conversation?.chatBusy ?? Boolean(conversation?.busy && !running(conversation));

function notice(message) {
  ui['notice-message'].textContent = message;
  ui.notice.hidden = !message;
}

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('El servidor no devolvió una respuesta válida.');
  }
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(result.error || 'No se pudo completar la solicitud.'), { status: response.status });
  }
  return result;
}

function renderPanels() {
  const hasConversation = Boolean(memory.conversation);
  ui.history.hidden = !memory.historyOpen;
  ui.chat.hidden = !memory.chatOpen || !hasConversation;
  ui['chat-toggle'].setAttribute('aria-disabled', String(!hasConversation));
  ui['chat-toggle'].title = hasConversation
    ? (ui.chat.hidden ? 'Abrir chat del proyecto' : 'Ocultar chat del proyecto')
    : 'Abre o crea un proyecto para usar el chat';
  ui['chat-toggle'].setAttribute('aria-expanded', String(!ui.chat.hidden));
  ui['history-toggle'].setAttribute('aria-expanded', String(memory.historyOpen));
  ui.layout.classList.toggle('history-closed', !memory.historyOpen);
  ui.layout.classList.toggle('chat-open', !ui.chat.hidden);
}

function renderRuntime() {
  if (!memory.runtime) return;
  ui.runtime.hidden = false;
  ui.runtime.dataset.on = String(memory.runtime.available);
  const provider = memory.runtime.provider || 'Codex';
  ui.runtime.textContent = memory.runtime.available ? `${provider} disponible` : `${provider} no disponible`;
  ui.runtime.title = memory.runtime.detail || '';
}

function historyButton(label, callback, attrs = {}) {
  return element('button', { type: 'button', className: 'history-item', click: callback, ...attrs }, label);
}

function renderHistory() {
  const open = new Set([...ui['history-content'].querySelectorAll('details[open]')].map(group => group.dataset.projectId));
  const groups = memory.projects.map(project => element('details', {
    'data-project-id': project.id, open: open.has(project.id) || memory.project?.id === project.id,
  }, element('summary', { className: 'history-summary' }, project.name),
  element('div', { className: 'history-items' }, (project.conversations ?? []).map(conversation => {
    const current = memory.conversation?.id === conversation.id;
    return historyButton(conversation.title, () => openConversation(conversation.id), {
      className: current ? 'history-item current' : 'history-item', 'aria-current': current ? 'page' : null,
    });
  }), historyButton('+ Nueva conversación', () => newConversation(project), { className: 'history-item add' }))));
  ui['history-content'].replaceChildren(...(groups.length ? groups :
    [element('p', { className: 'panel-empty' }, 'Tus proyectos y conversaciones aparecerán aquí.')]));
}

function syncProject(project, conversation) {
  const previous = memory.projects.find(item => item.id === project.id);
  const conversations = project.conversations ?? previous?.conversations ?? [];
  const entry = { id: conversation.id, title: conversation.title };
  const updated = conversations.some(item => item.id === entry.id)
    ? conversations.map(item => item.id === entry.id ? entry : item)
    : [entry, ...conversations];
  const next = { ...project, conversations: updated };
  memory.projects = previous ? memory.projects.map(item => item.id === next.id ? next : item) : [next, ...memory.projects];
  memory.project = next;
}

function renderChat() {
  const messages = memory.conversation?.messages ?? [];
  const signature = JSON.stringify([memory.conversation?.id, messages]);
  if (ui['chat-messages'].dataset.version !== signature) {
    const scroll = ui['chat-messages'];
    const atEnd = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 45;
    scroll.replaceChildren(...(messages.length ? messages.map(createMessage) :
      [element('p', { className: 'panel-empty' }, 'Las preguntas y respuestas de esta conversación aparecerán aquí.')]));
    if (atEnd) scroll.scrollTop = scroll.scrollHeight;
    scroll.dataset.version = signature;
  }
  const disabled = chatBusy(memory.conversation) || memory.pendingAction;
  for (const control of ui['chat-form'].querySelectorAll('button')) {
    control.disabled = disabled || (control.value === 'plan' && running(memory.conversation));
  }
}

async function resumeProject(project) {
  const checkpoint = project.continuity?.checkpoint;
  const pending = project.resumeConversationId || (checkpoint && checkpoint.status !== 'completed' && checkpoint.conversationId);
  const last = (pending && project.conversations?.find(chat => chat.id === pending)) || project.conversations?.at(0);
  if (last) await openConversation(last.id);
  else await newConversation(project);
}

function createSessionView() {
  const title = element('h1', {}, memory.conversation.title);
  const context = element('p', { className: 'session-context' }, memory.project.name + ' · ' + (memory.project.target || ''));
  const continuity = createProjectContinuity({
    onSave: brief => updateProjectContinuity('/brief', async () => brief),
    onExport: exportProjectContinuity,
    onImport: importProjectContinuity,
    onOpen: openConversation,
  });
  const run = element('div', { 'aria-label': 'Trabajo en proceso' });
  run.addEventListener('click', event => {
    const details = event.target.closest('summary')?.closest('[data-step-id]');
    if (details) memory.stepPreferences.set(details.dataset.stepId, !details.open);
  });
  const attachments = element('div');
  const compose = createComposer((prompt, files, button, onDone) => submitMessage(prompt, 'plan', files, button, onDone));
  const history = element('div');
  const layout = element('section', { className: 'session' },
    element('header', {}, title, context), continuity.view, run, attachments, compose.form, history);
  ui.main.replaceChildren(layout);
  ui.main.setAttribute('aria-busy', 'false');
  memory.currentView = { title, continuity, run, attachments, compose, history };
  memory.savedSnapshot = null;
}

function renderPreviousRuns(runs, history) {
  if (!runs.length) return history.replaceChildren();
  history.replaceChildren(element('details', { className: 'run-activity' },
    element('summary', {}, 'Planes anteriores'),
    ...runs.map(run => element('details', {},
      element('summary', {}, run.summary?.split('\n')[0] || 'Plan anterior'),
      createRunView(run, new Set(), () => {})))));
  for (const approval of history.querySelectorAll('.primary')) approval.hidden = true;
}

function updateSession() {
  if (!memory.currentView) createSessionView();
  const { title, continuity, run, attachments, compose, history } = memory.currentView;
  const current = memory.conversation;
  const previous = memory.savedSnapshot;
  if (previous?.runId !== current.run?.id) memory.stepPreferences.clear();
  title.textContent = current.title;
  continuity.refresh(memory.project.continuity, current.id);
  const runVersion = JSON.stringify(current.run);
  if (previous?.runVersion !== runVersion) {
    const sameRun = Boolean(current.run && previous?.runId === current.run.id);
    const verified = sameRun && current.run.progress?.completed > previous.completed;
    const opened = new Set(sameRun ? [...run.querySelectorAll('details[open]')].map(item => item.dataset.stepId) : []);
    const active = current.run?.steps?.find(step => step.status === 'running');
    const planner = current.run?.steps?.find(step => step.agent === 'planner');
    if (active && active.id !== previous?.activeId && memory.stepPreferences.get(active.id) !== false) opened.add(active.id);
    if (planner && current.run.status === 'awaiting_approval' && memory.stepPreferences.get(planner.id) !== false) opened.add(planner.id);
    const blocked = current.run?.steps?.find(step => step.status === 'blocked');
    if (blocked && memory.stepPreferences.get(blocked.id) !== false) opened.add(blocked.id);
    const focus = run.contains(document.activeElement) && document.activeElement.closest('[data-step-id]')?.dataset.stepId;
    run.replaceChildren(...[createRunView(current.run, opened, approveRun, verified, resumeRun)].filter(Boolean));
    if (focus) [...run.querySelectorAll('[data-step-id]')].find(item => item.dataset.stepId === focus)?.querySelector('summary')?.focus();
  }
  const attachmentVersion = JSON.stringify(current.attachments);
  if (previous?.attachmentVersion !== attachmentVersion) {
    attachments.replaceChildren(...[createAttachments(current.attachments)].filter(Boolean));
  }
  const historyVersion = JSON.stringify(current.previousRuns);
  if (previous?.historyVersion !== historyVersion) renderPreviousRuns(current.previousRuns ?? [], history);
  compose.submit.disabled = memory.pendingAction || running(current) || chatBusy(current);
  memory.savedSnapshot = { runVersion, attachmentVersion, historyVersion, runId: current.run?.id,
    completed: current.run?.progress?.completed ?? 0,
    activeId: current.run?.steps?.find(step => step.status === 'running')?.id };
  renderChat();
}

function updateConversation(conversation, project) {
  const titleChanged = memory.conversation?.title !== conversation.title;
  const projectChanged = memory.project?.id !== project.id;
  memory.conversation = conversation;
  syncProject(project, conversation);
  if (titleChanged || projectChanged) renderHistory();
  if (!memory.currentView) renderPanels();
  updateSession();
  schedulePoll();
}

function rememberConversation(id) {
  const url = new URL(location.href);
  if (id) url.searchParams.set('c', id);
  else url.searchParams.delete('c');
  history.replaceState(null, '', url);
}

function leaveConversation() {
  memory.selection += 1;
  clearTimeout(memory.poll);
  memory.conversation = null;
  memory.project = null;
  memory.currentView = null;
  memory.chatOpen = false;
  memory.stepPreferences.clear();
  ui['chat-input'].value = '';
  chatFiles.clear();
}

function showHome() {
  leaveConversation();
  notice('');
  if (mobile.matches) memory.historyOpen = false;
  rememberConversation(null);
  ui.main.replaceChildren(createLanding(memory.projects, showSetup, resumeProject));
  ui.main.setAttribute('aria-busy', 'false');
  renderPanels();
  renderHistory();
}

function showSetup(mode) {
  leaveConversation();
  notice('');
  if (mobile.matches) memory.historyOpen = false;
  const saved = memory.projects.filter(project => project.mode === mode);
  ui.main.replaceChildren(createSetup(mode, saved, {
    onCreate: (form, submit) => createProject(mode, form, submit),
    onHome: showHome,
    onResume: resumeProject,
    onSwitchMode: showSetup,
  }));
  ui.main.setAttribute('aria-busy', 'false');
  window.scrollTo(0, 0);
  ui.main.querySelector('#project-name')?.focus({ preventScroll: true });
  renderPanels();
  renderHistory();
}

function startSelection() {
  leaveConversation();
  if (mobile.matches) memory.historyOpen = false;
  ui.main.setAttribute('aria-busy', 'true');
  ui.main.replaceChildren(element('p', { className: 'initial-message', role: 'status' }, 'Abriendo conversación…'));
  renderPanels();
  return memory.selection;
}

async function openConversation(id) {
  const marker = startSelection();
  try {
    const { conversation, project } = await api(pathFor('conversations', id));
    if (marker !== memory.selection) return;
    rememberConversation(id);
    updateConversation(conversation, project);
    window.scrollTo(0, 0);
    ui.main.focus({ preventScroll: true });
  } catch (error) {
    if (marker !== memory.selection) return;
    showHome();
    notice(error.message);
  }
}

async function newConversation(project) {
  const marker = startSelection();
  try {
    const { conversation } = await api(pathFor('projects', project.id) + '/conversations', {});
    if (marker !== memory.selection) return;
    const current = await api(pathFor('conversations', conversation.id));
    if (marker !== memory.selection) return;
    rememberConversation(current.conversation.id);
    updateConversation(current.conversation, current.project);
    ui.main.querySelector('#work-request')?.focus();
  } catch (error) {
    if (marker !== memory.selection) return;
    showHome();
    notice(error.message);
  }
}

function encodeFile(file, stripSharedDirectory = false) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve({
      path: stripSharedDirectory && file.webkitRelativePath
        ? file.webkitRelativePath.split('/').slice(1).join('/') : file.webkitRelativePath || file.name,
      content: String(reader.result).split(',', 2)[1],
    }));
    reader.addEventListener('error', () => reject(new Error('No se pudo leer ' + file.name + '.')));
    reader.readAsDataURL(file);
  });
}

async function createProject(mode, form, button) {
  const name = form.name.trim();
  const target = form.target.trim();
  const marker = memory.selection;
  if (!name) return notice('Escribe un nombre para el proyecto.');
  if (mode === 'existing' && !target && !form.files.length) {
    return notice('Indica la ruta del repositorio o adjunta sus archivos.');
  }
  notice('');
  button.disabled = true;
  try {
    const files = await Promise.all(form.files.map(file => encodeFile(file, mode === 'existing' && !target)));
    const { project, conversation } = await api('/api/workspace/projects', {
      name, mode, ...(target ? { target } : {}), ...(files.length ? { files } : {}),
    });
    if (marker !== memory.selection) return;
    rememberConversation(conversation.id);
    updateConversation(conversation, project);
    const prompt = ui.main.querySelector('#work-request');
    if (form.request.trim()) {
      prompt.value = form.request;
      await submitMessage(form.request, 'plan', [], memory.currentView.compose.submit, () => { prompt.value = ''; });
    } else prompt.focus();
  } catch (error) {
    if (marker === memory.selection) notice(error.message);
  } finally {
    button.disabled = false;
  }
}

function acceptResponse(conversation, project, sequence) {
  if (conversation.id !== memory.conversation?.id || sequence < memory.handledRequest) return;
  memory.handledRequest = sequence;
  updateConversation(conversation, project);
}

async function toConversation(suffix, body, button, onDone = () => {}) {
  if (memory.pendingAction || !memory.conversation) return;
  const id = memory.conversation.id;
  const marker = memory.selection;
  const project = memory.project;
  memory.pendingAction = true;
  clearTimeout(memory.poll);
  if (button) button.disabled = true;
  const sequence = ++memory.requestId;
  try {
    const { conversation } = await api(pathFor('conversations', id) + suffix, await body());
    if (marker !== memory.selection) return;
    acceptResponse(conversation, project, sequence);
    if (suffix === '/resume') notice('');
    onDone();
  } catch (error) {
    if (marker !== memory.selection) return;
    if (suffix === '/resume' && error.status === 409) {
      const current = await api(pathFor('conversations', id)).catch(() => null);
      if (marker !== memory.selection) return;
      if (current) acceptResponse(current.conversation, current.project, sequence);
    }
    notice(error.message);
  } finally {
    memory.pendingAction = false;
    if (button) button.disabled = false;
    if (memory.conversation) updateSession();
    schedulePoll();
  }
}

function submitMessage(text, kind, files, button, onDone) {
  if (!text.trim()) return notice('Escribe un pedido para acompañar el material adjunto.');
  return toConversation('/messages', async () => ({
    text: text.trim(), kind, ...(files.length ? { files: await Promise.all(files.map(file => encodeFile(file))) } : {}),
  }), button, onDone);
}

function approveRun(id, button) {
  return toConversation('/approve', () => ({ runId: id }), button);
}

function resumeRun(id, reviewedChanges, reviewId, button) {
  return toConversation('/resume', () => ({
    runId: id, ...(reviewedChanges ? { reviewedChanges, reviewId } : {}),
  }), button);
}

async function updateProjectContinuity(suffix, body) {
  if (memory.pendingAction || !memory.project) return false;
  const marker = memory.selection;
  const id = memory.project.id;
  const sequence = ++memory.requestId;
  memory.pendingAction = true;
  clearTimeout(memory.poll);
  try {
    const { project } = await api(pathFor('projects', id) + suffix, await body());
    if (marker !== memory.selection) return false;
    acceptResponse(memory.conversation, project, sequence);
    notice(suffix === '/import' ? 'Contexto del proyecto importado.' : 'Ficha del proyecto guardada.');
    return true;
  } catch (error) {
    if (marker === memory.selection) notice(error.message);
    return false;
  } finally {
    memory.pendingAction = false;
    if (memory.conversation) updateSession();
    schedulePoll();
  }
}

function importProjectContinuity(file) {
  return updateProjectContinuity('/import', async () => {
    if (file.size > 1024 * 1024) throw new Error('La copia de continuidad supera 1 MiB.');
    try {
      return JSON.parse(await file.text());
    } catch {
      throw new Error('Selecciona una copia de continuidad en formato JSON.');
    }
  });
}

async function exportProjectContinuity() {
  if (!memory.project) return;
  const marker = memory.selection;
  const { id, name } = memory.project;
  try {
    const backup = await api(pathFor('projects', id) + '/export');
    if (marker !== memory.selection) return;
    const file = new Blob([JSON.stringify(backup, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(file);
    const prefix = name.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 70) || 'proyecto';
    const link = element('a', { href: url, download: prefix + '-continuidad.json' });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    if (marker === memory.selection) notice(error.message);
  }
}

function schedulePoll() {
  clearTimeout(memory.poll);
  if (!memory.pendingAction && (running(memory.conversation) || chatBusy(memory.conversation) || memory.conversation?.busy)) {
    memory.poll = setTimeout(pollConversation, 1600);
  }
}

async function pollConversation() {
  const id = memory.conversation?.id;
  if (!id) return;
  const marker = memory.selection;
  const sequence = ++memory.requestId;
  try {
    const { conversation, project } = await api(pathFor('conversations', id));
    if (marker === memory.selection) acceptResponse(conversation, project, sequence);
  } catch (error) {
    if (marker === memory.selection) notice(error.message);
  } finally {
    if (marker === memory.selection) schedulePoll();
  }
}

function toggleHistory() {
  memory.historyOpen = !memory.historyOpen;
  if (memory.historyOpen && mobile.matches) memory.chatOpen = false;
  renderPanels();
}

function toggleChat(force = !memory.chatOpen) {
  if (force && !memory.conversation) {
    notice('Abre o crea un proyecto primero para usar el chat.');
    return;
  }
  memory.chatOpen = force && Boolean(memory.conversation);
  if (memory.chatOpen && mobile.matches) memory.historyOpen = false;
  renderPanels();
  if (memory.chatOpen) ui['chat-input'].focus();
  else ui['chat-toggle'].focus();
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  ui['theme-toggle'].setAttribute('aria-pressed', String(theme === 'light'));
  localStorage.setItem('ecc-workspace-theme', theme);
}

function bindControls() {
  ui['chat-files'].replaceChildren(chatFiles.view);
  byId('home-button').addEventListener('click', showHome);
  byId('new-project').addEventListener('click', () => showSetup('greenfield'));
  byId('close-notice').addEventListener('click', () => notice(''));
  byId('close-chat').addEventListener('click', () => toggleChat(false));
  ui['history-toggle'].addEventListener('click', toggleHistory);
  ui['chat-toggle'].addEventListener('click', () => toggleChat());
  ui['theme-toggle'].addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'));
  ui['chat-form'].addEventListener('submit', event => {
    event.preventDefault();
    submitMessage(ui['chat-input'].value, event.submitter?.value || 'chat', chatFiles.getFiles(), event.submitter,
      () => { ui['chat-input'].value = ''; chatFiles.clear(); });
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!ui.notice.hidden) notice('');
    else if (memory.chatOpen) toggleChat(false);
    else if (memory.historyOpen && mobile.matches) toggleHistory();
  });
}

async function start() {
  setTheme(localStorage.getItem('ecc-workspace-theme') === 'light' ? 'light' : 'dark');
  bindControls();
  renderPanels();
  try {
    const { projects, runtime } = await api('/api/workspace');
    Object.assign(memory, { projects, runtime });
    renderRuntime();
    const id = new URL(location.href).searchParams.get('c');
    if (id) await openConversation(id);
    else showHome();
  } catch (error) {
    showHome();
    notice(error.message);
  }
}

start();
