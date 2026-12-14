'use strict';
const { randomUUID } = require('node:crypto');
const { LMStudioApi, LMStudioError, cancelled } = require('./api.cjs');
const { HistoryStore } = require('./history.cjs');
const { readLimit } = require('./limits.cjs');
const { validatePredictionRequest } = require('./presets.cjs');
const { skillContext } = require('./skills.cjs');

const MAX_REPLY_CHARS = 65536;

// The queue, clear markers and v1 history files must use the same JSON identity
// even if the caller reuses a nested key while model discovery is pending.
function snapshotConversation(value) {
  if (value == null || typeof value === 'string') return value;
  try {
    if (!Array.isArray(value)) throw new TypeError();
    const snapshot = JSON.parse(JSON.stringify(value, (_, part) => {
      if (part === null || typeof part === 'string' || typeof part === 'boolean' || Number.isFinite(part)
        || Array.isArray(part) || Object.prototype.toString.call(part) === '[object Object]') return part;
      // JSON would silently drop undefined fields or turn missing array elements and NaN into null.
      throw new TypeError();
    }));
    if (!Array.isArray(snapshot)) throw new TypeError();
    return snapshot;
  } catch {
    throw new LMStudioError('lmstudio_input', 'conversation 须为字符串或 JSON 数组，请检查缺失值、非有限数字和循环引用');
  }
}

function formatReply(turn, model) {
  const limitHint = turn.hasPresetMaxTokens === true
    ? '可继续提问或调整预设的最大生成 token 数及 maxTokens。'
    : '可继续提问或调整 maxTokens。';
  const text = turn.assistant + (turn.truncated ? `\n\n（本地模型回复达到生成上限；${limitHint}）` : '');
  if (text.length > MAX_REPLY_CHARS) throw new LMStudioError('reply_too_large', '本地模型回复过长');
  const reply = { text, truncated: Boolean(turn.truncated), model };
  if (reply.truncated) reply.rawText = turn.assistant;
  return reply;
}

class LMStudioClient {
  constructor(options = {}) {
    this.maxTokens = readLimit('maxTokens', options.maxTokens);
    this.timeoutMs = readLimit('timeoutMs', options.timeoutMs);
    this.api = new LMStudioApi({ ...options, timeoutMs: this.timeoutMs });
    this.history = new HistoryStore(options);
    this.baseUrl = this.api.baseUrl;
    this.model = options.model || '';
    this.maxImageBytes = this.history.maxImageBytes;
    this.historyImages = this.history.historyImages;
    this.historyImageBytes = this.history.historyImageBytes;
  }

  models(signal) {
    return this.api.models(signal);
  }

  resolveModel(selected = this.model, signal) {
    return this.api.resolveModel(selected, signal);
  }

  clearHistory(conversation, model) {
    const key = snapshotConversation(conversation);
    if (!this.history.root || !key) return;
    this.history.clear(this.baseUrl, key, model || this.model);
  }

  async chat(request = {}) {
    const { signal, timeoutMs = this.timeoutMs } = request;
    if (signal?.aborted) throw cancelled();
    readLimit('timeoutMs', timeoutMs, 1);
    const conversation = snapshotConversation(request.conversation);
    if (conversation && !this.history.root) {
      throw new LMStudioError('lmstudio_config', '启用会话历史需要提供 root 数据目录');
    }
    const run = async canUseHistory => {
      const model = request.model || this.model || await this.api.resolveModel('', signal);
      const options = { ...request, model, timeoutMs };
      if (!conversation) return this.#executeChat(options);
      const identity = [this.baseUrl, conversation, model];
      return this.history.withLock(identity, signal, () => this.#executeChat(options, identity, canUseHistory));
    };
    return conversation ? this.history.trackTurn(this.baseUrl, conversation, run) : run();
  }

  async #executeChat({ id, model, input, system = '', preset, skill, signal, timeoutMs }, identity, canUseHistory) {
    if (signal?.aborted) throw cancelled();
    const prepared = this.history.prepareInput(input);
    // A clear during discovery or queuing makes this turn stateless, including replay.
    const store = identity && canUseHistory(model) ? this.history.load(identity) : { turns: [] };

    if (id) {
      const previous = store.turns.find(t => t.id === id);
      if (previous) return formatReply(previous, model);
    }

    const prediction = preset?.request !== undefined ? validatePredictionRequest(preset.request) : undefined;
    const systemText = [
      typeof system === 'string' ? system.trim() : '',
      typeof preset?.prompt === 'string' ? preset.prompt.trim() : '',
      skillContext(skill),
    ].filter(Boolean).join('\n\n');

    const chars = systemText.length + prepared.chars;
    if (chars > this.history.historyChars) {
      throw new LMStudioError('lmstudio_context', '预设、技能和本次消息超出本地上下文字数上限，请缩短内容或调整 historyChars');
    }

    const started = Date.now();
    const turns = this.history.trim(store.turns, {
      chars,
      images: prepared.images,
      bytes: prepared.bytes,
    });

    // Snapshot retained assets before awaiting the model. clearHistory can then remove them immediately.
    const encoded = new Map();
    const messages = turns.flatMap(t => [
      { role: 'user', content: this.history.buildContent(t, store, undefined, encoded) },
      { role: 'assistant', content: t.assistant },
    ]);
    if (prepared.images || encoded.size) {
      await this.api.ensureVision(model, { signal, timeoutMs: Math.min(5000, timeoutMs) });
    }
    if (systemText) messages.unshift({ role: 'system', content: systemText });
    messages.push({
      role: 'user',
      content: this.history.buildContent({ user: prepared.text, input: prepared.input }, store, prepared.pending, encoded),
    });

    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) {
      throw new LMStudioError('timeout', 'LM Studio 图片准备超时，本任务未自动重发');
    }

    const maxTokens = Math.min(prediction?.max_tokens ?? this.maxTokens, this.maxTokens);
    const { content, truncated } = await this.api.chatCompletion(
      { ...prediction, model, messages, max_tokens: maxTokens },
      { signal, timeoutMs: remaining },
    );

    const turn = { id: id || randomUUID(), user: prepared.text, assistant: content, truncated };
    if (prepared.images) turn.input = prepared.input;
    if (truncated && prediction?.max_tokens) turn.hasPresetMaxTokens = true;
    const reply = formatReply(turn, model);

    if (identity && canUseHistory(model)) {
      const retained = this.history.trim([...store.turns, turn]);
      if (!retained.length) retained.push(turn);
      this.history.commit(store, retained, prepared.pending);
    }

    return reply;
  }
}

module.exports = { LMStudioClient, MAX_REPLY_CHARS };
