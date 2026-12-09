'use strict';
const { randomUUID } = require('node:crypto');
const { LMStudioApi, LMStudioError, cancelled } = require('./api.cjs');
const { HistoryStore } = require('./history.cjs');
const { MAX_IMAGE_BYTES } = require('./media.cjs');
const { validatePredictionRequest } = require('./presets.cjs');
const { skillContext } = require('./skills.cjs');

const MAX_REPLY_CHARS = 65536;

function formatReply(turn, hasPresetMaxTokens) {
  const limitHint = hasPresetMaxTokens
    ? '可继续提问或调整预设的最大生成 token 数及 maxTokens。'
    : '可继续提问或调整 maxTokens。';
  const text = turn.assistant + (turn.truncated ? `\n\n（本地模型回复达到生成上限；${limitHint}）` : '');
  if (text.length > MAX_REPLY_CHARS) throw new LMStudioError('reply_too_large', '本地模型回复过长');
  return text;
}

class LMStudioClient {
  constructor(options = {}) {
    this.api = new LMStudioApi(options);
    this.history = new HistoryStore(options);
    this.baseUrl = this.api.baseUrl;
    this.model = options.model || '';
    this.maxTokens = options.maxTokens ?? 2048;
    this.timeoutMs = options.timeoutMs ?? 300000;
    this.maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_BYTES;
    this.historyImages = options.historyImages ?? 4;
    this.historyImageBytes = options.historyImageBytes ?? 20 * 1024 * 1024;
  }

  models(signal) {
    return this.api.models(signal);
  }

  resolveModel(selected = this.model, signal) {
    return this.api.resolveModel(selected, signal);
  }

  clearHistory(conversation, model) {
    if (!this.history.root || !conversation) return;
    this.history.clear(this.baseUrl, conversation, model || this.model);
  }

  async chat(request = {}) {
    const { signal, conversation } = request;
    if (signal?.aborted) throw cancelled();
    if (conversation && !this.history.root) {
      throw new LMStudioError('lmstudio_config', '启用会话历史需要提供 root 数据目录');
    }
    const run = async canCommit => {
      const model = request.model || this.model || await this.api.resolveModel('', signal);
      const options = { ...request, model };
      if (!conversation) return this.#executeChat(options);
      const identity = [this.baseUrl, conversation, model];
      return this.history.withLock(identity, signal, () => this.#executeChat(options, identity, canCommit));
    };
    return conversation ? this.history.trackTurn(this.baseUrl, conversation, run) : run();
  }

  async #executeChat({ id, model, input, system = '', preset, skill, signal, timeoutMs = this.timeoutMs }, identity, canCommit) {
    if (signal?.aborted) throw cancelled();
    const prepared = this.history.prepareInput(input);
    const store = identity ? this.history.load(identity) : { turns: [] };
    const hasPresetMaxTokens = Boolean(preset?.request?.max_tokens);

    if (id) {
      const previous = store.turns.find(t => t.id === id);
      if (previous) {
        return { text: formatReply(previous, hasPresetMaxTokens), truncated: Boolean(previous.truncated), model };
      }
    }

    const prediction = preset?.request !== undefined ? validatePredictionRequest(preset.request) : undefined;
    const systemText = [
      typeof system === 'string' ? system.trim() : '',
      typeof preset?.prompt === 'string' ? preset.prompt.trim() : '',
      skillContext(skill),
    ].filter(Boolean).join('\n\n');

    if (systemText.length + prepared.text.length > this.history.historyChars) {
      throw new LMStudioError('lmstudio_context', '预设、技能和本次消息超出本地上下文字数上限，请缩短内容或调整 historyChars');
    }

    const started = Date.now();
    const turns = this.history.trim(store.turns, {
      chars: systemText.length + prepared.text.length,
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
    const text = formatReply(turn, hasPresetMaxTokens);

    if (identity && canCommit(model)) {
      const retained = this.history.trim([...store.turns, turn]);
      if (!retained.length) retained.push(turn);
      this.history.commit(store, retained, prepared.pending);
    }

    return { text, truncated, model };
  }
}

module.exports = { LMStudioClient, MAX_REPLY_CHARS };
