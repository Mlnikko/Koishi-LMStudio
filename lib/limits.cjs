'use strict';
const { LMStudioError } = require('./api.cjs');
const { MAX_IMAGE_BYTES } = require('./media.cjs');

// Shared by the Koishi schema and programmatic clients: [minimum, maximum, default].
const LIMITS = Object.freeze({
  maxTokens: [1, 32768, 2048],
  historyTurns: [1, 100, 20],
  historyChars: [1500, 256000, 12000],
  historyImages: [1, 100, 4],
  historyImageBytes: [1, 2147483647, 20 * 1024 * 1024],
  maxImageBytes: [1, 2147483647, MAX_IMAGE_BYTES],
  timeoutMs: [1000, 2147483647, 300000],
});

function readLimit(key, value, min = LIMITS[key][0]) {
  const [, max, fallback] = LIMITS[key];
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new LMStudioError('lmstudio_config', `${key} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return value;
}

module.exports = { LIMITS, readLimit };
