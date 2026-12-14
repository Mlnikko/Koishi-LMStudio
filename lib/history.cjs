'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { LMStudioError, cancelled } = require('./api.cjs');
const { sniffImage } = require('./media.cjs');
const { readLimit } = require('./limits.cjs');
const { writeAtomic, writeJson, readJsonFile } = require('./storage.cjs');

const assetName = value => typeof value === 'string' && /^[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(value);

const validStoredInput = input => Array.isArray(input) && input.length > 0 && input.every(s =>
  s?.type === 'text'
    ? typeof s.text === 'string'
    : s?.type === 'image' && assetName(s.asset) && typeof s.mime === 'string'
      && Number.isSafeInteger(s.size) && s.size > 0);

const imageStats = input => (input || [])
  .filter(s => s.type === 'image')
  .reduce((stats, s) => ({ images: stats.images + 1, bytes: stats.bytes + s.size }), { images: 0, bytes: 0 });

const hasImages = input => input?.some(s => s.type === 'image');

// Match buildContent: image messages keep the original segments, including whitespace.
const inputChars = (text, input) => hasImages(input)
  ? input.reduce((sum, s) => sum + (s.type === 'text' ? s.text.length : 0), 0)
  : text.length;

const turnChars = turn => inputChars(turn.user, turn.input) + turn.assistant.length;

const historyCorrupt = () => new LMStudioError('lmstudio_history', '本地会话记录损坏，请检查记录或用 /lm.new 开启新会话');

// Clients sharing a history file must share its queue, even with different budgets.
const queues = new Map();
const pendingTurns = new Set();

function resolveDirectory(dir) {
  try { return fs.realpathSync.native(dir); }
  catch (err) {
    const parent = path.dirname(dir);
    if (err.code !== 'ENOENT' || parent === dir) throw err;
    // A fresh history directory can still have a symlinked ancestor.
    return path.join(resolveDirectory(parent), path.basename(dir));
  }
}

class HistoryStore {
  #directory;

  constructor({ root, historyTurns, historyChars, historyImages, historyImageBytes, maxImageBytes }) {
    this.root = root && path.resolve(root);
    this.historyTurns = readLimit('historyTurns', historyTurns);
    this.historyChars = readLimit('historyChars', historyChars);
    this.historyImages = readLimit('historyImages', historyImages);
    this.historyImageBytes = readLimit('historyImageBytes', historyImageBytes);
    this.maxImageBytes = readLimit('maxImageBytes', maxImageBytes);
  }

  get directory() {
    return this.#directory ??= resolveDirectory(path.join(this.root, 'history'));
  }

  location(identity) {
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return {
      file: path.join(this.directory, key + '.json'),
      assets: path.join(this.directory, key + '-images'),
      identity,
    };
  }

  async trackTurn(baseUrl, conversation, run) {
    // Register before model discovery so a concurrent clear can invalidate both reads and writes.
    const turn = { scope: JSON.stringify([this.directory, baseUrl, conversation]), clearedModels: new Set() };
    pendingTurns.add(turn);
    try {
      return await run(model => !turn.clearedModels.has('') && !turn.clearedModels.has(model));
    } finally {
      pendingTurns.delete(turn);
    }
  }

  async withLock(identity, signal, fn) {
    const lockKey = this.location(identity).file;
    const previous = queues.get(lockKey) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    queues.set(lockKey, tail);
    tail.then(() => {
      if (queues.get(lockKey) === tail) queues.delete(lockKey);
    });
    try {
      if (signal) {
        await new Promise((resolve, reject) => {
          if (signal.aborted) return reject(cancelled());
          const onAbort = () => reject(cancelled());
          signal.addEventListener('abort', onAbort, { once: true });
          previous.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
        });
      } else {
        await previous;
      }
      return await fn();
    } finally {
      release();
    }
  }

  load(identity) {
    const loc = this.location(identity);
    const value = readJsonFile(loc.file, { missing: null, invalidError: historyCorrupt });
    if (value === null) return { ...loc, turns: [] };
    if (!value || typeof value !== 'object' || value.version !== 1
      || JSON.stringify(value.identity) !== JSON.stringify(identity) || !Array.isArray(value.turns)
      || value.turns.some(t => !t || typeof t !== 'object' || typeof t.id !== 'string'
        || typeof t.user !== 'string' || typeof t.assistant !== 'string'
        || (t.input !== undefined && !validStoredInput(t.input)))) {
      throw historyCorrupt();
    }
    return { ...loc, turns: value.turns };
  }

  storedModels(baseUrl, conversation) {
    let entries;
    try { entries = fs.readdirSync(this.directory, { withFileTypes: true }); }
    catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const key = JSON.stringify(conversation);
    const models = new Set();
    for (const entry of entries) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json(?:\.clearing)?$/.test(entry.name)) continue;
      // Version 1 stores the conversation and model inside each hashed JSON file.
      let record;
      try { record = JSON.parse(fs.readFileSync(path.join(this.directory, entry.name), 'utf8')); }
      catch (err) {
        if (err instanceof SyntaxError || err.code === 'ENOENT') continue;
        throw err;
      }
      const identity = record?.identity;
      if (Array.isArray(identity) && identity.length === 3 && identity[0] === baseUrl
        && JSON.stringify(identity[1]) === key && typeof identity[2] === 'string'
        && path.basename(this.location(identity).file) === entry.name.replace(/\.clearing$/, '')) {
        models.add(identity[2]);
      }
    }
    return models;
  }

  clear(baseUrl, conversation, model) {
    const models = model ? [model] : this.storedModels(baseUrl, conversation);
    const scope = JSON.stringify([this.directory, baseUrl, conversation]);
    for (const turn of pendingTurns) {
      if (turn.scope === scope) turn.clearedModels.add(model || '');
    }
    for (const selected of models) {
      const { file, assets } = this.location([baseUrl, conversation, selected]);
      // Hide the record before deleting assets. Keep its identity discoverable if cleanup fails.
      const clearing = file + '.clearing';
      try { fs.renameSync(file, clearing); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      fs.rmSync(assets, { recursive: true, force: true });
      fs.rmSync(clearing, { force: true });
    }
  }

  trim(turns, reserve = {}) {
    const selected = turns.slice(-this.historyTurns);
    let chars = (reserve.chars || 0) + selected.reduce((sum, t) => sum + turnChars(t), 0);
    let images = reserve.images || 0;
    let bytes = reserve.bytes || 0;
    for (const turn of selected) {
      const stats = imageStats(turn.input);
      images += stats.images;
      bytes += stats.bytes;
    }
    while (selected.length && (chars > this.historyChars || images > this.historyImages || bytes > this.historyImageBytes)) {
      const first = selected.shift();
      const stats = imageStats(first.input);
      chars -= turnChars(first);
      images -= stats.images;
      bytes -= stats.bytes;
    }
    return selected;
  }

  readAsset(file, expected) {
    let bytes;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > this.maxImageBytes) {
        throw new LMStudioError('lmstudio_image', '本地图片文件无效或超过上限');
      }
      bytes = fs.readFileSync(file);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new LMStudioError('lmstudio_image', '会话图片文件缺失，请重新发送原图或用 /lm.new 开启新话题');
      }
      throw err;
    }
    const type = sniffImage(bytes);
    const asset = createHash('sha256').update(bytes).digest('hex') + '.' + type.ext;
    if (expected && (expected.asset !== asset || expected.mime !== type.mime || expected.size !== bytes.length)) {
      throw new LMStudioError('lmstudio_image', '会话图片校验失败，请重新发送原图或用 /lm.new 开启新话题');
    }
    return bytes;
  }

  prepareInput(rawInput) {
    const list = typeof rawInput === 'string' ? [{ type: 'text', text: rawInput }] : rawInput;
    if (!Array.isArray(list) || !list.length) {
      throw new LMStudioError('lmstudio_input', '消息内容不能为空');
    }
    const pending = new Map();
    const input = list.map(segment => {
      if (segment?.type === 'text' && typeof segment.text === 'string') {
        return { type: 'text', text: segment.text };
      }
      if (segment?.type !== 'image' || !Buffer.isBuffer(segment.bytes)) {
        throw new LMStudioError('lmstudio_image', '输入图片数据无效');
      }
      if (segment.bytes.length > this.maxImageBytes) {
        throw new LMStudioError('lmstudio_image', '本地图片文件无效或超过上限');
      }
      const type = sniffImage(segment.bytes);
      const asset = createHash('sha256').update(segment.bytes).digest('hex') + '.' + type.ext;
      pending.set(asset, segment.bytes);
      return { type: 'image', asset, mime: type.mime, size: segment.bytes.length };
    });
    const text = input.filter(s => s.type === 'text').map(s => s.text).join('\n').trim();
    const stats = imageStats(input);
    if (!text && !stats.images) {
      throw new LMStudioError('lmstudio_input', '消息内容不能为空');
    }
    if (stats.images > this.historyImages || stats.bytes > this.historyImageBytes) {
      throw new LMStudioError('lmstudio_image', '本次图片超过本地会话图片上限，请减少图片或调整本地历史配置');
    }
    return { text, input, pending, chars: inputChars(text, input), ...stats };
  }

  buildContent(turn, store, pending = new Map(), encoded = new Map()) {
    if (!hasImages(turn.input)) return turn.user;
    return turn.input.map(s => {
      if (s.type === 'text') return { type: 'text', text: s.text };
      let cached = encoded.get(s.asset);
      if (cached && (cached.mime !== s.mime || cached.size !== s.size)) {
        throw new LMStudioError('lmstudio_image', '会话图片校验失败，请重新发送原图或用 /lm.new 开启新话题');
      }
      if (!cached) {
        const bytes = pending.get(s.asset) || this.readAsset(path.join(store.assets, s.asset), s);
        cached = { mime: s.mime, size: s.size, url: `data:${s.mime};base64,${bytes.toString('base64')}` };
        encoded.set(s.asset, cached);
      }
      return { type: 'image_url', image_url: { url: cached.url } };
    });
  }

  commit(store, turns, pending) {
    const referenced = new Set(turns.flatMap(t =>
      (t.input || []).filter(s => s.type === 'image').map(s => s.asset)));
    for (const [asset, bytes] of pending) {
      if (!referenced.has(asset)) continue;
      // Publish content-addressed images before updating history JSON.
      writeAtomic(path.join(store.assets, asset), bytes);
    }
    writeJson(store.file, { version: 1, identity: store.identity, turns });
    // Prune unreferenced images after commit (best effort).
    try {
      for (const name of fs.readdirSync(store.assets)) {
        if (assetName(name) && !referenced.has(name)) {
          try { fs.unlinkSync(path.join(store.assets, name)); } catch {}
        }
      }
    } catch {}
  }
}

module.exports = { HistoryStore, imageStats };
