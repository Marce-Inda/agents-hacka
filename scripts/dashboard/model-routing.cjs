'use strict';

const MODEL_IDS = Object.freeze({
  lightning: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  super: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  ultra: 'nvidia/nemotron-3-ultra-550b-a55b',
});

const { lightning, super: superModel, ultra } = MODEL_IDS;
const OPENROUTER_MODELS = Object.freeze({
  flint: 'recursive/flint-v1.1:free',
  particle: 'particle-ai/particle-1:free',
});
const MAX_FILES_FOR_LIGHTWEIGHT_REVIEW = 5;
const SPECIALIZED_ROLES = new Set(['architect', 'code-architect', 'security-reviewer']);

function modelRoute({ kind, step, run, projectMode, hasAttachments, requiresVision }) {
  if (requiresVision) return [superModel];
  const agent = step?.agent;
  if (SPECIALIZED_ROLES.has(agent)) return [ultra, superModel];
  if ((kind === 'intake' && projectMode === 'greenfield') || hasAttachments) return [superModel, ultra];

  const sensitive = run?.steps?.some(item => SPECIALIZED_ROLES.has(item.agent));
  const boundedReview = agent === 'code-reviewer' && run?.changes?.complete === true
    && Number.isInteger(run.changes.total) && run.changes.total >= 0
    && run.changes.total <= MAX_FILES_FOR_LIGHTWEIGHT_REVIEW;
  if (kind === 'chat' || kind === 'intake' || (!sensitive && (agent === 'code-explorer' || boundedReview))) {
    return [lightning, superModel, ultra];
  }
  return [superModel, ultra];
}

function providerFailure(message) {
  if (typeof message !== 'string') return null;
  const status = /^\s*(\d{3})\s*$/.exec(message)?.[1]
    || /\b(?:http(?:\/\d+(?:\.\d+)?)?|status(?:[ _]code)?)"?\s*[:=]?\s*(\d{3})\b/i.exec(message)?.[1];
  if (/^Quota exceeded\. Check your plan and billing details\.?\s*$/i.test(message)) return 'shared_quota';
  if (status === '402' || /\b(?:account|organization|project|provider|shared)[ _-]+(?:[\w-]+[ _-]+){0,2}(?:quota|rate limit)\b|\b(?:quota|rate limit) (?:for|on) (?:your |the )?(?:account|organization|project)\b|\b(?:insufficient_quota|billing_hard_limit_reached|usage[ _-]+limit(?:[ _-]+reached)?)\b/i.test(message)) {
    return 'shared_quota';
  }
  if (['401', '403'].includes(status) || /\b(?:unauthorized|forbidden|invalid[_ -]+api[_ -]+key|not logged in|authentication(?:error| failed| required)?)\b/i.test(message)) {
    return 'authentication';
  }
  if (status === '429' || /\b(?:rate[_ -]?limit(?:error|ed)?|too many requests|model[_ -]+quota[_ -]+exceeded)\b/i.test(message)) {
    return 'rate_limit';
  }
  if (['408', '500', '502', '503', '504'].includes(status) || /\b(?:model[_ -]+not[_ -]+found|model[_ -]+unavailable|model[_ -]+overloaded|no endpoints found|service unavailable|bad gateway|gateway timeout|connection refused|error sending request for url|stream disconnected)\b/i.test(message)) {
    return 'unavailable';
  }
  return null;
}

module.exports = { MODEL_IDS, OPENROUTER_MODELS, modelRoute, providerFailure };
