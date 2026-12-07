'use strict';
const fs = require('node:fs');
const path = require('node:path');

const LM_STUDIO_PRESET_PREFIX = 'lmstudio/';
const MAX_FILE_BYTES = 256 * 1024;
const numberBetween = (min, max) => value => Number.isFinite(value) && value >= min && value <= max;
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const penalties = numberBetween(-2, 2);
// Desktop presets store optional settings as { checked, value }. The
// neutral values below disable the corresponding sampler in the HTTP API.
const parameters = [
  ['temperature', 'temperature', numberBetween(0, 2)],
  ['topKSampling', 'top_k', nonnegativeInteger],
  ['topPSampling', 'top_p', numberBetween(0, 1), 1],
  ['repeatPenalty', 'repeat_penalty', numberBetween(0, Infinity), 1],
  ['llama.presencePenalty', 'presence_penalty', penalties, 0],
  ['llama.frequencyPenalty', 'frequency_penalty', penalties, 0],
  ['maxPredictedTokens', 'max_tokens', value => nonnegativeInteger(value) && value > 0],
  ['stopStrings', 'stop', value => Array.isArray(value) && value.length <= 32
    && value.every(s => typeof s === 'string' && s.length > 0 && s.length <= 256)],
  ['seed', 'seed', Number.isSafeInteger],
];

function lmStudioPresetName(name) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 64
    || /[<>\x00-\x1f\x7f]/.test(name)) throw Error('LM Studio 预设名称须为 1–64 字的单行文本');
  return LM_STUDIO_PRESET_PREFIX + name;
}

function readLMStudioPresets(dir) {
  if (!dir) return [];
  let files;
  try { files = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) {
    if (err.code === 'ENOENT') return [];
    throw Error('无法读取 lmStudioPresetsDir，请检查目录和读取权限');
  }
  return files.flatMap(file => {
    if (!file.isFile() || !file.name.endsWith('.preset.json')) return [];
    try {
      const filename = path.join(dir, file.name);
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return [];
      const document = JSON.parse(fs.readFileSync(filename, 'utf8'));
      return [{ name: lmStudioPresetName(document.name), fields: document.operation?.fields }];
    } catch { return []; }
  });
}

function readPredictionFields(fields) {
  if (!Array.isArray(fields)) throw Error('LM Studio 预设的推理配置格式无效');
  const values = new Map(fields.map(field => [field?.key, field?.value]));
  const prompt = values.has('llm.prediction.systemPrompt') ? values.get('llm.prediction.systemPrompt') : '';
  if (typeof prompt !== 'string') throw Error('LM Studio 预设的系统提示词必须是文本');
  const request = {};
  for (const [key, name, , disabled] of parameters) {
    const field = values.get('llm.prediction.' + key);
    const value = field === false || field?.checked === false ? disabled
      : field?.checked === true ? field.value : field;
    if (value !== undefined) request[name] = value;
  }
  return { prompt: prompt.trim(), request };
}

function validatePredictionRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('LM Studio 预设参数格式无效');
  const checked = {};
  for (const [, name, valid] of parameters) {
    if (!Object.hasOwn(request, name)) continue;
    if (!valid(request[name])) throw Error('LM Studio 预设参数无效：' + name);
    checked[name] = request[name];
  }
  if (Object.keys(checked).length !== Object.keys(request).length) throw Error('LM Studio 预设包含未知请求参数');
  return checked;
}

module.exports = { LM_STUDIO_PRESET_PREFIX, lmStudioPresetName, readLMStudioPresets, readPredictionFields, validatePredictionRequest };
