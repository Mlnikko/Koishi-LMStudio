'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { LMStudioError, cancelled } = require('./api.cjs');
const { sniffImage, MAX_IMAGE_BYTES } = require('./media.cjs');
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

const historyCorrupt = () => new LMStudioError('lmstudio_history', '本地会话记录损坏，请检查记录或用 /lm.new 开启新会话');

class HistoryStore {
  #queues = new Map();
  #epochs = new Map();

  constructor({
    root,
    historyTurns = 20,
    historyChars = 12000,
    historyImages = 4,
    historyImageBytes = 20 * 1024 * 1024,
    maxImageBytes = MAX_IMAGE_BYTES,
  }) {
    Object.assign(this, { root, historyTurns, historyChars, historyImages, historyImageBytes, maxImageBytes });
  }

  location(identity) {
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return {
      file: path.join(this.root, 'history', key + '.json'),
      assets: path.join(this.root, 'history', key + '-images'),
      identity,
    };
  }

  epoch(identity) {
    return this.#epochs.get(this.location(identity).file) || 0;
  }

  async withLock(identity, signal, fn) {
    const lockKey = this.location(identity).file;
    const previous = this.#queues.get(lockKey) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => current, () => current);
    this.#queues.set(lockKey, tail);
    try {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(cancelled());
        const onAbort = () => { cleanup(); reject(cancelled()); };
        const cleanup = () => signal?.removeEventListener('abort', onAbort);
        signal?.addEventListener('abort', onAbort, { once: true });
        previous.then(() => { cleanup(); resolve(); }, () => { cleanup(); resolve(); });
      });
      return await fn(this.#epochs.get(lockKey) || 0);
    } finally {
      release();
      if (this.#queues.get(lockKey) === tail) {
        this.#queues.delete(lockKey);
        this.#epochs.delete(lockKey);
      }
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

  clear(identity) {
    const { file, assets } = this.location(identity);
    const removeFiles = () => {
      fs.rmSync(file, { force: true });
      fs.rmSync(assets, { recursive: true, force: true });
    };
    const previous = this.#queues.get(file);
    if (!previous) {
      removeFiles();
      return;
    }
    const nextEpoch = (this.#epochs.get(file) || 0) + 1;
    this.#epochs.set(file, nextEpoch);
    const tail = previous.then(removeFiles, removeFiles).finally(() => {
      if (this.#queues.get(file) === tail) {
        this.#queues.delete(file);
        this.#epochs.delete(file);
      }
    });
    this.#queues.set(file, tail);
  }

  trim(turns, reserve = {}) {
    const selected = turns.slice(-this.historyTurns);
    let chars = (reserve.chars || 0) + selected.reduce((sum, t) => sum + t.user.length + t.assistant.length, 0);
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
      chars -= first.user.length + first.assistant.length;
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
    return { text, input, pending, ...stats };
  }

  buildContent(turn, store, pending = new Map(), encoded = new Map()) {
    if (!turn.input?.some(s => s.type === 'image')) return turn.user;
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
