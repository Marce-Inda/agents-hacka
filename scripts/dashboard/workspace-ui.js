const formatter = new Intl.DateTimeFormat('es', { dateStyle: 'short', timeStyle: 'short' });
const formatTime = value => value && Number.isFinite(Date.parse(value)) ? formatter.format(new Date(value)) : '';
const dayFormatter = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeZone: 'UTC' });
const statusLabels = Object.freeze({
  planning: 'Preparando plan', awaiting_approval: 'Requiere aprobación', running: 'En curso',
  completed: 'Terminado', blocked: 'Bloqueado', queued: 'En espera',
});
const eventLabels = Object.freeze({
  approved: 'Aprobación', blocked: 'Bloqueo', command: 'Comando', file: 'Archivos',
  model: 'Modelo', 'model-fallback': 'Cambio de modelo', resumed: 'Reanudación', runtime: 'Ejecución',
  started: 'Inicio', test: 'Prueba', verified: 'Verificación',
});
const stepMarkers = Object.freeze({ completed: '✓', running: '›', queued: '·', blocked: '!' });
const providerLabels = Object.freeze({
  nvidia: 'NVIDIA',
  openrouter: 'OpenRouter',
  local: 'Colab/Local',
  'local-strong': 'Colab A100',
});
const projectArt = Object.freeze({ greenfield: 'katana-desenfundada.webp', existing: 'katana-en-vaina.webp' });

export function element(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'click') node.addEventListener('click', value);
    else if (key === 'submit') node.addEventListener('submit', value);
    else if (key === 'className') node.className = value;
    else if (key === 'disabled' || key === 'required' || key === 'open' || key === 'hidden') node[key] = value;
    else if (value != null) node.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child != null) node.append(child);
  return node;
}

const button = (label, click, className = 'button') => element('button', { type: 'button', className, click }, label);
const text = (content, className) => element('p', { className }, content);
const status = value => element('span', { className: 'status', 'data-status': value }, statusLabels[value] ?? value);

function projectIllustration(mode, className) {
  return element('img', {
    className, src: '/workspace-assets/' + projectArt[mode],
    alt: '', width: 480, height: 160, decoding: 'async',
  });
}

function projectChoices(onChoose) {
  const choices = [
    ['greenfield', 'Empezar desde cero', 'Describe lo que quieres construir y reúne tus ideas o documentación.'],
    ['existing', 'Proyecto existente', 'Abre una carpeta de código y define qué quieres agregar, corregir o cambiar.'],
  ];
  return element('div', { className: 'choices' }, choices.map(([mode, title, description]) =>
    element('button', { type: 'button', className: 'choice', click: () => onChoose(mode) },
      projectIllustration(mode, 'choice-art'),
      element('span', { className: 'choice-title' }, title), element('span', { className: 'choice-arrow', 'aria-hidden': 'true' }, '→'),
      element('small', {}, description))));
}

function resumeProjects(projects, onResume) {
  return projects.length ? element('section', { className: 'resume' },
    element('h2', {}, 'Retomar un proyecto'),
    element('div', { className: 'resume-list' },
      projects.map(project => button(project.name, () => onResume(project))))) : null;
}

export function createLanding(projects, onChoose, onResume) {
  return element('section', { className: 'landing', 'aria-labelledby': 'landing-title' },
    element('div', { className: 'landing-intro' },
      element('div', { className: 'landing-copy' },
        element('h1', { id: 'landing-title' }, '¿En qué vamos a trabajar?'),
        text('Selecciona un punto de partida. Revisa quién hará cada tarea y sigue el avance desde el mismo lugar.', 'lead')),
      element('img', {
        className: 'landing-art', src: '/workspace-assets/jade-slash.webp',
        alt: '', width: 896, height: 896, decoding: 'async',
      })),
    projectChoices(onChoose),
    resumeProjects(projects, onResume));
}

const MAX_FILES = 500;
const MAX_BYTES = 12 * 1024 * 1024;
const privateFolders = new Set(['.git', '.agents', '.codex', '.claude', '.ssh', 'node_modules']);

function picker(label, directory, addFiles) {
  const input = element('input', { type: 'file', multiple: '', 'aria-label': label, webkitdirectory: directory ? '' : null });
  input.addEventListener('change', () => {
    addFiles(Array.from(input.files));
    input.value = '';
  });
  return element('label', { className: 'button file-picker' }, label, input);
}

export function createFilePicker() {
  let selected = [];
  const list = element('ul', { className: 'selected-files', 'aria-label': 'Archivos seleccionados', hidden: true });
  const error = text('', 'field-note blocker');
  error.hidden = true;
  error.setAttribute('role', 'status');
  const refresh = () => {
    list.hidden = selected.length === 0;
    list.replaceChildren(...selected.map(file => element('li', {},
      file.webkitRelativePath || file.name, ' ',
      button('Quitar', () => { selected = selected.filter(item => item !== file); refresh(); }))));
  };
  const add = files => {
    error.hidden = true;
    const accepted = files.filter(file => !(file.webkitRelativePath || file.name).split('/')
      .some(part => privateFolders.has(part.toLowerCase())));
    const merged = new Map([...selected, ...accepted].map(file => [file.webkitRelativePath || file.name, file]));
    const proposed = [...merged.values()];
    if (proposed.length > MAX_FILES || proposed.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) {
      error.textContent = 'Puedes adjuntar hasta 500 archivos y 12 MiB en total.';
      error.hidden = false;
      return;
    }
    if (accepted.length < files.length) {
      error.textContent = 'Se omitieron carpetas internas, privadas o de dependencias.';
      error.hidden = false;
    }
    selected = proposed;
    refresh();
  };
  return {
    view: element('div', {},
      element('div', { className: 'file-actions' }, picker('Adjuntar archivos', false, add), picker('Adjuntar carpeta', true, add)),
      error, list),
    getFiles: () => selected,
    clear: () => { selected = []; error.hidden = true; refresh(); },
  };
}

export function createSetup(mode, projects, handlers) {
  const existing = mode === 'existing';
  const files = createFilePicker();
  const submitButton = element('button', { type: 'submit', className: 'button primary' }, 'Crear espacio');
  const name = element('input', { type: 'text', id: 'project-name', required: true, maxlength: 120, autocomplete: 'off' });
  const target = element('input', { type: 'text', id: 'project-target', maxlength: 2048, spellcheck: 'false', placeholder: '/ruta/al/proyecto', 'aria-describedby': 'target-help' });
  const request = element('textarea', { id: 'project-request', rows: 4, maxlength: 16000,
    placeholder: existing ? 'Por ejemplo, agrega exportación CSV a los reportes.' : 'Por ejemplo, necesito un gestor de tareas para mi equipo.' });
  const form = element('form', { className: 'form-card', submit: event => {
    event.preventDefault();
    handlers.onCreate({ name: name.value, target: target.value, request: request.value, files: files.getFiles() }, submitButton);
  } },
  element('div', { className: 'field' }, element('label', { for: name.id }, 'Nombre del proyecto'), name),
  existing ? element('div', { className: 'field' },
    element('label', { for: target.id }, 'Ruta absoluta de la carpeta local'), target,
    element('p', { className: 'field-note', id: 'target-help' }, 'Indica la ruta para trabajar sobre esa carpeta. Si adjuntas una carpeta y dejas la ruta vacía, se trabajará sobre una copia.')) : null,
  element('div', { className: 'field' }, element('label', { for: request.id }, '¿Qué quieres hacer?'), request),
  element('fieldset', { className: 'setup-files' },
    element('legend', {}, existing ? 'Archivos y carpetas' : 'Documentación de referencia'),
    files.view),
  element('div', { className: 'form-actions' }, submitButton));
  const modeSwitch = element('div', { className: 'setup-modes', role: 'group', 'aria-label': 'Tipo de proyecto' },
    element('button', {
      type: 'button',
      className: existing ? 'button' : 'button primary',
      'aria-pressed': String(!existing),
      click: () => { if (existing) handlers.onSwitchMode?.('greenfield'); },
    }, 'Empezar desde cero'),
    element('button', {
      type: 'button',
      className: existing ? 'button primary' : 'button',
      'aria-pressed': String(existing),
      click: () => { if (!existing) handlers.onSwitchMode?.('existing'); },
    }, 'Proyecto existente'));
  return element('section', { className: 'setup', 'aria-labelledby': 'setup-title' },
    button('← Inicio', handlers.onHome, 'button back'),
    modeSwitch,
    element('header', { className: 'setup-header' },
      element('div', {},
        element('h1', { id: 'setup-title' }, existing ? 'Abrir un proyecto existente' : 'Empezar desde cero'),
        text(existing ? 'Usa una carpeta local o importa una copia del proyecto.' : 'Agrega una idea y, si tienes material de referencia, adjúntalo.', 'lead')),
      projectIllustration(mode, 'setup-art')),
    form, resumeProjects(projects, handlers.onResume));
}

function eventList(events) {
  return element('ul', { className: 'events' }, events.slice(-40).map(event => element('li', {},
    event.at ? element('time', { className: 'event-time', datetime: event.at }, formatTime(event.at)) : null,
    eventLabels[event.kind] ? element('strong', { className: 'event-kind' }, eventLabels[event.kind]) : null,
    event.text || event.kind)));
}

function progressView(progress, verified = false) {
  const total = Number(progress?.total) || 0;
  if (!total) return null;
  const completed = Math.max(0, Math.min(total, Number(progress.completed) || 0));
  const percent = Math.round(Math.max(0, Math.min(100, Number(progress.percent) || 0)));
  return element('div', {},
    element('div', { className: 'progress-label' },
      element('span', {}, completed + ' de ' + total + ' hitos verificados'), element('strong', {}, percent + ' %')),
    element('div', { className: verified ? 'progress-track milestone-verified' : 'progress-track' },
      element('progress', { value: percent, max: 100, 'aria-label': 'Avance de hitos verificados' })));
}

function dependencyNames(step, ids) {
  if (Array.isArray(step.dependsOn)) return step.dependsOn.map(id => ids.get(id) || id);
  return step.dependsOn ? [ids.get(step.dependsOn) || step.dependsOn] : [];
}

const stepTitle = step => step.title || step.agent;

function phaseDescription(step) {
  const title = stepTitle(step);
  return step.responsibility && step.responsibility !== title ? title + ' · ' + step.responsibility : title;
}

function requestUsage(usage) {
  const providers = [];
  for (const [provider, label] of Object.entries(providerLabels)) {
    const { requests, failed } = usage?.[provider] ?? {};
    if (!Number.isSafeInteger(requests) || requests < 0) continue;
    const count = requests === 1 ? '1 solicitud' : requests + ' solicitudes';
    const failures = Number.isSafeInteger(failed) && failed > 0 && failed <= requests
      ? ' · ' + (failed === 1 ? '1 fallida' : failed + ' fallidas') : '';
    providers.push(label + ' · ' + count + failures);
  }
  return providers.join(' | ');
}

function modelLabel(model, provider) {
  const label = Object.hasOwn(providerLabels, provider) ? providerLabels[provider]
    : model.startsWith('nvidia/') ? providerLabels.nvidia : null;
  return label ? label + ' · ' + model : model;
}

function stepModel(step) {
  if (!step.model) return null;
  const style = 'step-time step-responsibility';
  const current = modelLabel(step.model, step.modelProvider);
  const planned = step.plannedModel && modelLabel(step.plannedModel, step.plannedProvider);
  if (!planned || planned === current) return text('Modelo · ' + current, style);
  const label = step.status === 'completed' ? 'Modelo usado' : 'Último modelo intentado';
  return text('Modelo previsto · ' + planned + ' · ' + label + ' · ' + current, style);
}

function stepDetails(step, ids, open, current) {
  const deps = dependencyNames(step, ids);
  const events = step.events ?? [];
  const usage = requestUsage(step.usage);
  const timing = [step.startedAt && 'Inicio ' + formatTime(step.startedAt),
    step.finishedAt && 'Fin ' + formatTime(step.finishedAt)].filter(Boolean).join(' · ');
  return element('li', {
    className: 'step-card', 'data-status': step.status, 'aria-current': current ? 'step' : null,
  },
    element('span', { className: 'step-marker', 'aria-hidden': 'true' }, stepMarkers[step.status] ?? '·'),
    element('details', { 'data-step-id': step.id, open },
      element('summary', {},
        element('div', { className: 'step-heading' }, element('h3', {}, stepTitle(step)), status(step.status)),
        step.title && step.title !== step.agent ? text('Agente · ' + step.agent, 'small-text step-responsibility') : null,
        step.responsibility && step.responsibility !== step.title ? text(step.responsibility, 'step-responsibility') : null,
        stepModel(step), usage ? text(usage, 'step-time step-responsibility') : null),
      element('div', { className: 'step-body' },
        deps.length ? text('Depende de ' + deps.join(', '), 'step-deps') : null,
        timing ? text(timing, 'step-time') : null,
        step.criteria?.length ? element('div', {},
          element('strong', {}, 'Cómo se verifica esta entrega'),
          element('ul', { className: 'criteria' }, step.criteria.map(criterion => element('li', {}, criterion)))) : null,
        step.result ? text(step.result, 'step-result') : null,
        progressView(step.progress),
        events.length ? eventList(events) : text('Todavía no hay actividad registrada.', 'small-text'))));
}

function approvalButton(run, onApprove) {
  const approve = button('Aprobar y ejecutar', () => onApprove(run.id, approve), 'button primary');
  return element('div', { className: 'form-actions' }, approve);
}

function changedFiles(changes, open = false) {
  if (!changes) return null;
  const labels = { added: 'Nuevo', modified: 'Modificado', deleted: 'Eliminado' };
  return element('details', { className: 'run-activity', open },
    element('summary', {}, 'Archivos con cambios · ' + changes.total),
    changes.complete ? null : text('La comprobación fue parcial.', 'small-text'),
    changes.files.length ? element('ul', { className: 'attachment-list' },
      changes.files.map(file => element('li', {}, (labels[file.kind] || file.kind) + ' · ' + file.path))) :
      text('No se detectaron cambios en los archivos comprobados.', 'small-text'));
}

const briefFields = [
  ['objective', 'Objetivo', 4000],
  ['demo', 'Qué debe funcionar en la demo', 2000],
  ['deadline', 'Fecha de entrega', 10],
  ['decisions', 'Decisiones confirmadas', 8020, true],
  ['mustHave', 'Imprescindible para la demo', 8020, true],
  ['niceToHave', 'Si queda tiempo', 8020, true],
];

function projectBriefDetails(brief) {
  const fields = briefFields.filter(([key]) => brief[key]?.length);
  if (!fields.length) return null;
  return element('dl', { className: 'project-brief' }, fields.map(([key, label, , list]) =>
    element('div', {}, element('dt', {}, label), element('dd', {}, list
      ? element('ul', { className: 'criteria' }, brief[key].map(item => element('li', {}, item)))
      : key === 'deadline' ? element('time', { datetime: brief[key] },
        Number.isFinite(Date.parse(brief[key])) ? dayFormatter.format(new Date(brief[key])) : brief[key]) : brief[key]))));
}

function checkpointEvidence(checkpoint) {
  const current = (checkpoint.steps ?? []).filter(step => step.status === 'completed')
    .map(step => ({ ...step, runId: checkpoint.runId }));
  const all = [...current, ...(checkpoint.recentVerified ?? [])];
  const unique = new Map();
  for (const step of all) {
    const key = JSON.stringify([step.runId, step.agent, step.title || step.responsibility]);
    if (!unique.has(key)) unique.set(key, step);
  }
  return [...unique.values()].slice(0, 8);
}

function projectCheckpoint(checkpoint, currentConversation, onOpen) {
  if (!checkpoint) return null;
  const verified = checkpointEvidence(checkpoint);
  return element('div', { className: 'project-checkpoint' },
    element('div', { className: 'section-heading' },
      element('h3', {}, checkpoint.imported ? 'Avance importado' : 'Último plan'), status(checkpoint.status)),
    checkpoint.summary && text(checkpoint.summary),
    checkpoint.error && text(checkpoint.error, 'blocker'),
    checkpoint.next && element('p', {},
      element('strong', {}, 'Siguiente hito'), ' · ' + (checkpoint.next.title || checkpoint.next.responsibility || checkpoint.next.agent)),
    verified.length ? element('details', { className: 'checkpoint-evidence' },
      element('summary', {}, 'Hitos verificados · ' + verified.length),
      element('ul', { className: 'criteria' }, verified.map(step =>
        element('li', {}, step.title || step.responsibility || step.agent, step.result && text(step.result, 'small-text'))))) : null,
    changedFiles(checkpoint.partial),
    checkpoint.conversationId && checkpoint.conversationId !== currentConversation
      ? button('Abrir conversación', () => onOpen?.(checkpoint.conversationId)) : null);
}

export function createProjectContinuity({ onSave, onExport, onImport, onOpen }) {
  let brief = {};
  const summary = element('div', { className: 'project-continuity-content' });
  const fields = new Map(briefFields.map(([key, , limit]) => [
    key, element(key === 'deadline' ? 'input' : 'textarea', {
      id: 'continuity-' + key, maxlength: limit,
      type: key === 'deadline' ? 'date' : null, rows: key === 'deadline' ? null : 2,
    }),
  ]));
  const save = element('button', { type: 'submit', className: 'button primary' }, 'Guardar ficha');
  const cancel = button('Cancelar', () => {
    form.hidden = true;
    edit.focus();
  });
  const form = element('form', { className: 'project-brief-form', hidden: true, submit: async event => {
    event.preventDefault();
    const values = Object.fromEntries(briefFields.map(([key, , , list]) => [
      key, list ? fields.get(key).value.split(/\r?\n/).map(item => item.trim()).filter(Boolean) : fields.get(key).value.trim(),
    ]));
    save.disabled = true;
    cancel.disabled = true;
    try {
      if (await onSave?.(values)) {
        form.hidden = true;
        edit.focus();
      }
    } finally {
      save.disabled = false;
      cancel.disabled = false;
    }
  } }, briefFields.map(([key, label, , list]) => element('div', { className: 'field' },
    element('label', { for: 'continuity-' + key }, label), fields.get(key),
    list ? text('Una entrada por línea.', 'field-note') : null)),
  element('div', { className: 'form-actions' }, cancel, save));
  const edit = button('Editar ficha', () => {
    if (!form.hidden) return fields.get('objective').focus();
    for (const [key, , , list] of briefFields) fields.get(key).value = list ? (brief[key] ?? []).join('\n') : (brief[key] ?? '');
    form.hidden = false;
    fields.get('objective').focus();
  });
  const exportButton = button('Exportar contexto', () => onExport?.());
  const input = element('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Importar contexto' });
  const importControl = element('label', { className: 'button file-picker' }, 'Importar contexto', input);
  input.addEventListener('change', () => {
    const [file] = input.files;
    input.value = '';
    if (file) onImport?.(file);
  });
  const view = element('section', { className: 'project-continuity', 'aria-labelledby': 'continuity-heading' },
    element('div', { className: 'section-heading' }, element('h2', { id: 'continuity-heading' }, 'Dónde quedamos'), edit),
    summary, form,
    element('div', { className: 'file-actions' }, exportButton, importControl));
  let displayed;
  return { view, refresh(continuity, currentConversation) {
    const signature = JSON.stringify([continuity, currentConversation]);
    if (signature === displayed) return;
    displayed = signature;
    brief = continuity?.brief ?? {};
    const overview = projectBriefDetails(brief);
    const checkpoint = projectCheckpoint(continuity?.checkpoint, currentConversation, onOpen);
    const repository = continuity?.repository;
    summary.replaceChildren(...[
      overview, checkpoint,
      repository?.commit && text([repository.branch, repository.commit.slice(0, 12)].filter(Boolean).join(' · '), 'small-text'),
      !overview && !checkpoint && text('Completa la ficha para compartir el objetivo y las decisiones entre conversaciones.', 'small-text'),
    ].filter(Boolean));
    exportButton.disabled = !continuity || (!overview && !checkpoint);
    importControl.hidden = continuity?.canImport !== true;
  } };
}

function resumeControls(run, onResume) {
  if (run.status !== 'blocked' || !run.resume || !onResume) return null;
  const requiresReview = run.resume.requiresReview === true;
  const review = requiresReview ? element('input', { type: 'checkbox' }) : null;
  const resume = button('Continuar plan', () => {
    if (!requiresReview || review.checked) onResume(run.id, requiresReview, run.resume.reviewId, resume);
  }, 'button primary');
  resume.disabled = requiresReview;
  review?.addEventListener('change', () => { resume.disabled = !review.checked; });
  return element('div', { className: 'continuity-resume' },
    review && element('label', {}, review, ' Revisé los cambios parciales y quiero continuar desde el estado actual del proyecto.'),
    resume);
}

export function createRunView(run, openSteps, onApprove, verified = false, onResume) {
  if (!run) return null;
  const steps = run.steps ?? [];
  const ids = new Map(steps.map(step => [step.id, stepTitle(step)]));
  const active = steps.find(step => step.status === 'running');
  const queued = steps.find(step => step.status === 'queued');
  const usage = requestUsage(run.usage);
  const open = id => openSteps === null ? steps.some(step => step.id === id && ['running', 'blocked'].includes(step.status)) : openSteps.has(id);
  return element('section', { className: 'run-view session', 'aria-label': 'Plan y seguimiento' },
    element('section', { className: 'overview' },
      element('div', { className: 'section-heading overview-heading' },
        element('div', { className: 'overview-title' },
          element('img', {
            className: 'plan-art', src: '/workspace-assets/guarda-katana.webp',
            alt: '', width: 224, height: 224, decoding: 'async',
          }),
          element('h2', {}, 'Plan de trabajo')),
        status(run.status)),
      run.summary ? text(run.summary) : null,
      run.workflow ? text('Flujo · ' + run.workflow, 'small-text') : null,
      progressView(run.progress, verified),
      text(usage ? 'Solicitudes al puente · ' + usage : 'Sin medición de solicitudes', 'small-text'),
      active || queued ? element('div', { className: 'phase-summary' },
        active ? element('p', {}, element('strong', {}, 'Ahora'), ' · ' + phaseDescription(active)) : null,
        queued ? element('p', {}, element('strong', {}, 'Siguiente'), ' · ' + phaseDescription(queued)) : null) : null,
      run.criteria?.length ? element('section', {},
        element('h3', {}, 'Criterios de verificación'),
        element('ul', { className: 'criteria' }, run.criteria.map(criterion => element('li', {}, criterion)))) : null,
      run.error ? text(run.error, 'blocker') : null,
      run.status === 'awaiting_approval' ? approvalButton(run, onApprove) : null),
    steps.length ? element('section', { className: 'steps' },
      element('h2', {}, 'Agentes asignados'),
      element('ol', { className: 'step-list', role: 'list' },
        steps.map(step => stepDetails(step, ids, open(step.id), step === active)))) : null,
    changedFiles(run.changes, run.resume?.requiresReview === true),
    resumeControls(run, onResume),
    run.events?.length ? element('section', { className: 'run-activity' }, element('h2', {}, 'Actividad'), eventList(run.events)) : null);
}

export function createAttachments(attachments = []) {
  if (!attachments.length) return null;
  return element('section', { className: 'attachments' },
    element('h2', {}, 'Archivos de referencia'),
    element('ul', { className: 'attachment-list' }, attachments.map(file => element('li', {}, file.path))));
}

export function createComposer(onSubmit) {
  const files = createFilePicker();
  const prompt = element('textarea', { id: 'work-request', required: true, rows: 4, maxlength: 16000, placeholder: 'Describe lo que quieres lograr en este proyecto.' });
  const submit = element('button', { type: 'submit', className: 'button primary' }, 'Preparar plan');
  const form = element('form', { className: 'compose', submit: event => {
    event.preventDefault();
    onSubmit(prompt.value, files.getFiles(), submit, () => { prompt.value = ''; files.clear(); });
  } }, element('h2', {}, 'Tarea del proyecto'), element('label', { for: prompt.id }, '¿Qué quieres hacer?'), prompt, files.view,
  element('div', { className: 'form-actions' }, submit));
  return { form, submit };
}

export function createMessage(message) {
  const user = message.role === 'user';
  return element('article', { className: 'message', 'data-role': message.role },
    element('h3', {}, (user ? 'Tú' : 'ECC') + (message.at ? ' · ' + formatTime(message.at) : '')),
    text(message.text));
}
