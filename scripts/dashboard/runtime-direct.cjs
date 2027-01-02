'use strict';

const { MODEL_IDS } = require('./model-routing.cjs');
const { loadImageAttachments } = require('./vision-attachments.cjs');

const STRONG_LOCAL_ROLES = new Set(['architect', 'code-architect', 'security-reviewer']);
const DEFAULT_OPENROUTER_FALLBACK_MODELS = ['nvidia/nemotron-3.5-super-vl:free'];
const OPENROUTER_FREE_MODEL = /^[a-z0-9_-]+\/[a-z0-9._-]+:free$/;
const DIRECT_FALLBACK_FAILURES = new Set(['rate_limit', 'shared_quota', 'unavailable', 'timeout']);

function openRouterFallbackModels(list) {
  const models = String(list || '').split(',').map(item => item.trim()).filter(Boolean);
  const valid = [...new Set(models.filter(model => OPENROUTER_FREE_MODEL.test(model)))];
  return valid.length ? valid : DEFAULT_OPENROUTER_FALLBACK_MODELS;
}

function createDirectRunner({
  gatewayUrl,
  managedProject,
  providerLabels,
  modelFailureMessages,
  providerTurnError,
  sanitizeText,
  timeoutMs,
  nvidiaApiKey,
  nvidiaFetch,
  openRouterApiKey,
  openRouterFetch,
  openRouterFallbackList,
  localModelUrl,
  localModel,
  localModelToken,
  localStrongModelUrl,
  localStrongModel,
  localPriority,
  localFetch,
  nvidiaTools,
  nvidiaWorkspaceRoot,
  nvidiaSandboxAvailable,
}) {
  const directNvidiaKey = typeof nvidiaApiKey === 'string' ? nvidiaApiKey.trim() : '';
  const directOpenRouterKey = typeof openRouterApiKey === 'string' ? openRouterApiKey.trim() : '';
  const directLocalUrlRaw = typeof localModelUrl === 'string' ? localModelUrl.trim() : '';
  const directLocalUrl = directLocalUrlRaw ? gatewayUrl(directLocalUrlRaw) : null;
  const directLocalModel = typeof localModel === 'string' ? localModel.trim() : '';
  const directLocalToken = typeof localModelToken === 'string' ? localModelToken.trim() : '';
  const directLocalStrongUrlRaw = typeof localStrongModelUrl === 'string' ? localStrongModelUrl.trim() : '';
  const directLocalStrongUrl = directLocalStrongUrlRaw ? gatewayUrl(directLocalStrongUrlRaw) : null;
  const directLocalStrongModel = typeof localStrongModel === 'string' ? localStrongModel.trim() : '';
  const hasLocalBase = Boolean(directLocalUrl && directLocalModel);
  const hasLocalStrong = Boolean(directLocalStrongUrl && directLocalStrongModel);
  const hasAnyLocal = hasLocalBase || hasLocalStrong;

  function status() {
    const provider = hasAnyLocal && !directNvidiaKey ? 'Colab/Local' : 'NVIDIA';
    if (directLocalUrlRaw && !directLocalUrl) {
      return { available: false, provider, detail: 'ECC_DASHBOARD_LOCAL_MODEL_URL debe ser local (127.0.0.1/localhost) y terminar en /v1.' };
    }
    if (directLocalStrongUrlRaw && !directLocalStrongUrl) {
      return { available: false, provider, detail: 'ECC_DASHBOARD_LOCAL_STRONG_MODEL_URL debe ser local (127.0.0.1/localhost) y terminar en /v1.' };
    }
    if (!directNvidiaKey && !hasAnyLocal) {
      return { available: false, provider, detail: 'Configura NVIDIA_API_KEY o ECC_DASHBOARD_LOCAL_MODEL_URL para usar el modo directo.' };
    }
    if (!nvidiaWorkspaceRoot || !nvidiaSandboxAvailable()) {
      return { available: false, provider, detail: 'NVIDIA directo requiere un espacio de trabajo y un entorno aislado para pruebas Node.' };
    }
    if (hasAnyLocal) {
      const tiers = [hasLocalBase && 'L4/Local', hasLocalStrong && 'A100'].filter(Boolean).join(' + ');
      const cloud = [directNvidiaKey && 'NVIDIA', directOpenRouterKey && 'OpenRouter'].filter(Boolean).join('/');
      const order = localPriority === 'fallback' && cloud
        ? `${cloud} con respaldo en Colab/Local (${tiers}).`
        : cloud ? `Colab/Local (${tiers}) con respaldo en ${cloud}.` : `Colab/Local (${tiers}) en modo directo.`;
      return { available: true, provider, detail: order };
    }
    return {
      available: true,
      provider,
      detail: directOpenRouterKey
        ? 'NVIDIA directo con respaldo gratuito de OpenRouter.'
        : 'NVIDIA directo. Los turnos usan la API de NVIDIA.',
    };
  }

  async function request(options, route, validate) {
    const project = managedProject(options.project, nvidiaWorkspaceRoot);
    const { createNvidiaTurn, createOpenRouterTurn, createLocalOpenAITurn } = require('./nvidia-direct.cjs');
    const createTools = nvidiaTools || require('./nvidia-tools.cjs').createNvidiaTools;
    const redactSecrets = [directNvidiaKey, directOpenRouterKey, directLocalToken].filter(Boolean);
    const images = loadImageAttachments(options.conversation, project, nvidiaWorkspaceRoot, sanitizeText);
    const deadline = Date.now() + timeoutMs;

    const baseLocalChoice = hasLocalBase ? {
      provider: 'local',
      model: directLocalModel,
      create: opts => createLocalOpenAITurn({ ...opts, baseUrl: directLocalUrl, providerId: 'local', providerLabel: providerLabels.local }),
      apiKey: directLocalToken,
      fetchImpl: localFetch,
    } : null;
    const strongLocalChoice = hasLocalStrong ? {
      provider: 'local-strong',
      model: directLocalStrongModel,
      create: opts => createLocalOpenAITurn({ ...opts, baseUrl: directLocalStrongUrl, providerId: 'local-strong', providerLabel: providerLabels['local-strong'] }),
      apiKey: directLocalToken,
      fetchImpl: localFetch,
    } : null;
    const preferStrong = Boolean(route?.requiresVision || STRONG_LOCAL_ROLES.has(route?.step?.agent));
    const localChoices = (preferStrong ? [strongLocalChoice, baseLocalChoice] : [baseLocalChoice, strongLocalChoice]).filter(Boolean);

    const cloudChoices = [];
    if (directNvidiaKey) {
      cloudChoices.push({
        provider: 'nvidia', model: MODEL_IDS.super, create: createNvidiaTurn,
        apiKey: directNvidiaKey, fetchImpl: nvidiaFetch,
      });
    }
    if (directOpenRouterKey) {
      for (const model of openRouterFallbackModels(openRouterFallbackList)) {
        cloudChoices.push({
          provider: 'openrouter', model, create: createOpenRouterTurn,
          apiKey: directOpenRouterKey, fetchImpl: openRouterFetch,
        });
      }
    }
    const choices = localPriority === 'fallback'
      ? [...cloudChoices, ...localChoices]
      : [...localChoices, ...cloudChoices];

    for (const [index, { provider, model, create, apiKey, fetchImpl }] of choices.entries()) {
      const label = providerLabels[provider];
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw providerTurnError('Se agotó el tiempo del turno.', 'timeout');
      const turn = create({ apiKey, fetchImpl, model, createTools, redactSecrets });
      options.onEvent?.({ kind: 'model', provider, model, text: `Modelo ${label}: ${model}.` });
      try {
        return validate(await turn({ ...options, project, images, timeoutMs: remaining }), model);
      } catch (error) {
        const reason = error.providerFailure;
        const message = modelFailureMessages[reason];
        if (!message) throw error;
        options.onEvent?.({ kind: 'provider-diagnostic', text: sanitizeText(error.message, 400) });
        const next = choices[index + 1];
        if (next && DIRECT_FALLBACK_FAILURES.has(reason)) {
          if (options.writable && (error.toolActivity || !options.canRetryWritable?.())) {
            throw providerTurnError(`${label} detuvo el turno porque ${message}. Revisa los cambios parciales antes de continuar.`, reason);
          }
          options.onEvent?.({
            kind: 'model-fallback',
            text: `Se cambia de ${label} a ${providerLabels[next.provider]} (${next.model}) porque ${message}.`,
          });
          continue;
        }
        const failure = providerTurnError(`${label} detuvo el turno porque ${message}.`, reason);
        if (reason === 'invalid_output' || (options.writable && error.toolActivity)) failure.retryableProviderFailure = true;
        throw failure;
      }
    }
  }

  return { status, request };
}

module.exports = {
  STRONG_LOCAL_ROLES,
  DIRECT_FALLBACK_FAILURES,
  openRouterFallbackModels,
  createDirectRunner,
};
