'use strict';

const { readFileSync, realpathSync, statSync } = require('node:fs');
const path = require('node:path');

const IMAGE_MIME_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});
const MAX_VISION_IMAGES = 4;
const MAX_VISION_IMAGE_BYTES = 4 * 1024 * 1024;

function isWithinDirectory(candidate, directory) {
  const relative = path.relative(directory, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function attachmentRequirements(conversation) {
  const attachments = conversation?.attachments || [];
  return {
    hasAttachments: attachments.length > 0,
    requiresVision: attachments.some(attachment => /\.(?:png|jpe?g|webp|gif)$/i.test(attachment.path)),
  };
}

function loadImageAttachments(conversation, project, workspaceRoot, sanitizeText = value => String(value || '').slice(0, 200)) {
  const attachments = conversation?.attachments || [];
  if (!attachments.length) return [];
  const allowedRoots = [];
  if (workspaceRoot) {
    try {
      allowedRoots.push(realpathSync(path.join(workspaceRoot, 'attachments')));
    } catch {
      // Attachments directory may not exist yet.
    }
  }
  if (project?.target) {
    try {
      allowedRoots.push(realpathSync(project.target));
    } catch {
      // Ignore unavailable project target here.
    }
  }
  if (!allowedRoots.length) return [];

  const images = [];
  for (const attachment of attachments) {
    if (images.length >= MAX_VISION_IMAGES) break;
    const ext = path.extname(String(attachment?.path || '')).toLowerCase();
    const mime = IMAGE_MIME_TYPES[ext];
    if (!mime || typeof attachment?.absolutePath !== 'string' || !attachment.absolutePath) continue;
    try {
      const resolved = realpathSync(attachment.absolutePath);
      if (!allowedRoots.some(root => isWithinDirectory(resolved, root))) continue;
      const stats = statSync(resolved);
      if (!stats.isFile() || stats.size === 0 || stats.size > MAX_VISION_IMAGE_BYTES) continue;
      const base64 = readFileSync(resolved).toString('base64');
      images.push({ path: sanitizeText(attachment.path, 200), dataUrl: `data:${mime};base64,${base64}` });
    } catch {
      // Skip unreadable or missing image attachments safely.
    }
  }
  return images;
}

module.exports = {
  IMAGE_MIME_TYPES,
  MAX_VISION_IMAGES,
  MAX_VISION_IMAGE_BYTES,
  attachmentRequirements,
  loadImageAttachments,
};
