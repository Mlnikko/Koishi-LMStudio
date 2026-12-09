'use strict';
const fs = require('node:fs');
const path = require('node:path');

const LM_STUDIO_PRESET_PREFIX = 'lmstudio/';
const MAX_PRESET_CHARS = 8000;
const MAX_DESKTOP_FILE_BYTES = 256 * 1024;
const MAX_CACHED_DESKTOP_DIRS = 16;

const desktopDirCache = new Map();

const numberBetween = (min, max) => value => Number.isFinite(value) && value >= min && value <= max;
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const penalties = numberBetween(-2, 2);

// LM Studio desktop presets store optional samplers as { checked, value }.
// Neutral values disable the corresponding sampler in /v1/chat/completions.
const PARAMETERS = [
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

function presetName(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 64
    || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(value) || /^[.]/.test(value) || /[. ]$/.test(value)
    || /^(?:off|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.\s]|$)/i.test(value)) {
    throw Error('预设名称须为 1–64 字且不含路径或特殊字符；off 为保留名称');
  }
  return value;
}

function desktopPresetName(name) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 64
    || /[<>\x00-\x1f\x7f]/.test(name)) {
    throw Error('LM Studio 预设名称须为 1–64 字的单行文本');
  }
  return LM_STUDIO_PRESET_PREFIX + name;
}

function validatePredictionRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw Error('LM Studio 预设参数格式无效');
  }
  const checked = {};
  for (const [, name, valid] of PARAMETERS) {
    if (!Object.hasOwn(request, name)) continue;
    const value = request[name];
    if (!valid(value)) throw Error('LM Studio 预设参数无效：' + name);
    checked[name] = Array.isArray(value) ? [...value] : value;
  }
  if (Object.keys(checked).length !== Object.keys(request).length) {
    throw Error('LM Studio 预设包含未知请求参数');
  }
  return checked;
}

function readPredictionFields(fields) {
  if (!Array.isArray(fields)) throw Error('LM Studio 预设的推理配置格式无效');
  const values = new Map(fields.map(field => [field?.key, field?.value]));
  const prompt = values.has('llm.prediction.systemPrompt') ? values.get('llm.prediction.systemPrompt') : '';
  if (typeof prompt !== 'string') throw Error('LM Studio 预设的系统提示词必须是文本');
  const request = {};
  for (const [key, name, , disabled] of PARAMETERS) {
    const field = values.get('llm.prediction.' + key);
    const value = field === false || field?.checked === false ? disabled
      : field?.checked === true ? field.value : field;
    if (value !== undefined) request[name] = value;
  }
  return { prompt: prompt.trim(), request: validatePredictionRequest(request) };
}

function readDesktopPresets(dir) {
  if (!dir) return [];
  let files;
  try { files = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) {
    desktopDirCache.delete(dir);
    if (err.code === 'ENOENT') return [];
    throw Error('无法读取 presetsDir，请检查目录和读取权限');
  }
  let cache = desktopDirCache.get(dir);
  if (!cache) {
    if (desktopDirCache.size >= MAX_CACHED_DESKTOP_DIRS) {
      desktopDirCache.delete(desktopDirCache.keys().next().value);
    }
    cache = new Map();
    desktopDirCache.set(dir, cache);
  }
  const seen = new Set();
  const results = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.preset.json')) continue;
    seen.add(file.name);
    try {
      const filename = path.join(dir, file.name);
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_DESKTOP_FILE_BYTES) {
        cache.delete(file.name);
        continue;
      }
      const cached = cache.get(file.name);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs
        && cached.size === stat.size && cached.ino === stat.ino) {
        if (cached.parsed) results.push(cached.parsed);
        continue;
      }
      const doc = JSON.parse(fs.readFileSync(filename, 'utf8'));
      const parsed = { name: desktopPresetName(doc.name), fields: doc.operation?.fields };
      cache.set(file.name, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, ino: stat.ino, parsed });
      results.push(parsed);
    } catch {
      cache.delete(file.name);
    }
  }
  for (const name of cache.keys()) {
    if (!seen.has(name)) cache.delete(name);
  }
  return results;
}

function readDesktopPreset(name, dir) {
  const validName = typeof name === 'string' && name.startsWith(LM_STUDIO_PRESET_PREFIX)
    ? desktopPresetName(name.slice(LM_STUDIO_PRESET_PREFIX.length))
    : desktopPresetName(name);
  const matches = readDesktopPresets(dir).filter(preset => preset.name === validName);
  if (!matches.length) throw Error(`未找到预设「${validName}」，请检查 presetsDir 或用 /lm.preset 查看列表`);
  if (matches.length > 1) throw Error(`有多个同名 LM Studio 预设「${validName}」，请在 LM Studio 中重命名`);
  const { prompt, request } = readPredictionFields(matches[0].fields);
  if (prompt.length > MAX_PRESET_CHARS || /\x00/.test(prompt)) {
    throw Error(`LM Studio 预设的系统提示词最多 ${MAX_PRESET_CHARS} 字`);
  }
  if (!prompt && !Object.keys(request).length) {
    throw Error('LM Studio 预设没有可用的系统提示词或推理参数');
  }
  return { name: validName, prompt, request };
}

class Presets {
  constructor(dir, desktopDir = '', { createDir = true } = {}) {
    this.dir = dir;
    this.desktopDir = desktopDir || '';
    if (createDir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  checkDirectory({ optional = false } = {}) {
    let stat;
    try { stat = fs.lstatSync(this.dir); }
    catch (err) {
      if (optional && err.code === 'ENOENT') return false;
      throw err;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('预设目录必须是本地普通目录');
    return true;
  }

  list() {
    const hasDir = this.checkDirectory({ optional: true });
    const markdown = hasDir ? fs.readdirSync(this.dir, { withFileTypes: true }).flatMap(entry => {
      if (!entry.isFile() || !entry.name.endsWith('.md')) return [];
      const name = entry.name.slice(0, -3);
      try { return [presetName(name)]; } catch { return []; }
    }) : [];
    const desktop = readDesktopPresets(this.desktopDir).map(preset => preset.name);
    return [...new Set([...markdown, ...desktop])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  read(name) {
    if (typeof name === 'string' && name.startsWith(LM_STUDIO_PRESET_PREFIX)) {
      return readDesktopPreset(desktopPresetName(name.slice(LM_STUDIO_PRESET_PREFIX.length)), this.desktopDir);
    }
    const validName = presetName(name);
    if (!this.checkDirectory({ optional: true })) {
      throw Error(`未找到预设「${validName}」，请用 /lm.preset 查看列表，或在 presets 目录中创建 ${validName}.md`);
    }
    const file = path.join(this.dir, validName + '.md');
    let prompt;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw Error('预设必须是普通 Markdown 文件，不支持符号链接');
      if (stat.size > MAX_PRESET_CHARS * 4 + 2048) throw Error(`预设正文最多 ${MAX_PRESET_CHARS} 字`);
      try { prompt = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)); }
      catch { throw Error('预设必须保存为 UTF-8 文本'); }
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw Error(`未找到预设「${validName}」，请用 /lm.preset 查看列表，或在 presets 目录中创建 ${validName}.md`);
      }
      throw err;
    }
    prompt = prompt.trim();
    if (!prompt || prompt.length > MAX_PRESET_CHARS || /\x00/.test(prompt)) {
      throw Error(`预设正文必须是非空文本，最多 ${MAX_PRESET_CHARS} 字`);
    }
    return { name: validName, prompt };
  }
}

module.exports = {
  LM_STUDIO_PRESET_PREFIX,
  MAX_PRESET_CHARS,
  Presets,
  presetName,
  readDesktopPresets,
  readDesktopPreset,
  readPredictionFields,
  validatePredictionRequest,
};
