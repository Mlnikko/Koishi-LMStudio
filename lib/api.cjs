'use strict';

class LMStudioError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LMStudioError';
    this.code = code;
  }
}

const cancelled = () => new LMStudioError('cancelled', '本地模型任务已停止');

function normalizeBaseUrl(baseUrl = 'http://127.0.0.1:1234/v1') {
  let url;
  try { url = new URL(baseUrl || 'http://127.0.0.1:1234/v1'); }
  catch { throw new LMStudioError('lmstudio_config', 'LM Studio 地址必须是本机 HTTP 回环地址和 /v1 路径。'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname.replace(/\/$/, '') !== '/v1') {
    throw new LMStudioError('lmstudio_config', 'LM Studio 地址必须是本机 HTTP 回环地址和 /v1 路径。');
  }
  return url.href.replace(/\/$/, '');
}

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const MODELS_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const VISION_CACHE_TTL_MS = 60_000;
const VISION_CACHE_MAX_ENTRIES = 64;

async function discardBody(response) {
  try { response?.body?.destroy?.(); } catch {}
  try { await response?.body?.cancel?.(); } catch {}
}

class LMStudioApi {
  #visionCache = new Map();

  constructor({ baseUrl = 'http://127.0.0.1:1234/v1', apiKey = '', timeoutMs = 300000 } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.apiKey = apiKey || '';
    this.timeoutMs = timeoutMs;
  }

  clearCache() {
    this.#visionCache.clear();
  }

  async request(endpoint, { body, signal, timeoutMs = 5000, native = false, maxBytes = DEFAULT_MAX_RESPONSE_BYTES } = {}) {
    if (signal?.aborted) throw cancelled();
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetch((native ? this.baseUrl.replace(/\/v1$/, '') : this.baseUrl) + endpoint, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        signal: combined,
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        await discardBody(response);
        throw new LMStudioError('lmstudio_auth', 'LM Studio 需要认证，请配置 apiKey');
      }
      if (!response.body) {
        throw new LMStudioError('lmstudio_protocol', 'LM Studio 未返回响应内容，请检查服务地址');
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes) {
          await discardBody(response);
          throw new LMStudioError('lmstudio_reply_large', 'LM Studio 返回内容过大');
        }
        chunks.push(chunk);
      }
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch {
        throw new LMStudioError('lmstudio_protocol', response.ok
          ? 'LM Studio 未返回有效 JSON，请检查服务地址'
          : `LM Studio 返回异常响应（HTTP ${response.status}），请检查服务地址或版本`);
      }
      if (!response.ok) {
        const message = typeof value.error?.message === 'string' ? value.error.message.slice(0, 400) : '';
        if (/insufficient system resources|insufficient.*memory|not enough memory|out of memory/i.test(message)) {
          throw new LMStudioError('lmstudio_memory', '本机可用内存不足，无法加载当前模型。请在 LM Studio 改用较小模型或释放内存后重试。');
        }
        throw new LMStudioError('lmstudio_http', `LM Studio 请求失败（HTTP ${response.status}）${message ? '：' + message : ''}`);
      }
      return value;
    } catch (err) {
      if (signal?.aborted) throw cancelled();
      if (timeout.aborted) {
        throw new LMStudioError('timeout', 'LM Studio 回复超时；请检查模型加载和电脑性能，本任务未自动重发');
      }
      if (err instanceof LMStudioError) throw err;
      throw new LMStudioError('lmstudio_offline', '无法连接 LM Studio，请在本机启动 API 服务并检查端口');
    }
  }

  async models(signal) {
    const value = await this.request('/models', { signal, maxBytes: MODELS_MAX_RESPONSE_BYTES });
    if (!Array.isArray(value.data)) {
      throw new LMStudioError('lmstudio_protocol', 'LM Studio 模型列表格式无效');
    }
    return value.data
      .filter(item => item && typeof item.id === 'string' && item.id.trim()
        && item.type !== 'embedding' && !/embed/i.test(item.id))
      .map(item => item.id);
  }

  async resolveModel(selected = '', signal) {
    const models = await this.models(signal);
    if (selected) {
      if (!models.includes(selected)) {
        const available = models.length ? `\n可用模型：\n${models.join('\n')}` : '';
        throw new LMStudioError('lmstudio_model', `LM Studio 未提供聊天模型 ${selected}，请加载模型后重试${available}`);
      }
      return selected;
    }
    if (!models.length) {
      throw new LMStudioError('lmstudio_model', 'LM Studio 尚无聊天模型，请先下载或加载模型');
    }
    if (models.length > 1) {
      throw new LMStudioError('lmstudio_model', '有多个本地聊天模型，请指定模型编号：\n' + models.join('\n'));
    }
    return models[0];
  }

  async ensureVision(model, { signal, timeoutMs = 5000 } = {}) {
    const now = Date.now();
    const cachedUntil = this.#visionCache.get(model);
    if (cachedUntil && cachedUntil > now) return;
    if (cachedUntil) this.#visionCache.delete(model);

    const value = await this.request('/api/v1/models', {
      signal,
      timeoutMs,
      native: true,
      maxBytes: MODELS_MAX_RESPONSE_BYTES,
    });
    if (!Array.isArray(value.models)) {
      throw new LMStudioError('lmstudio_protocol', '无法读取本地模型图片能力，请检查 LM Studio 版本');
    }
    const info = value.models.find(item =>
      item?.key === model || item?.loaded_instances?.some(instance => instance?.id === model));
    if (info?.capabilities?.vision !== true) {
      throw new LMStudioError('lmstudio_unsupported', '当前本地模型不支持图片，请选择视觉模型');
    }
    if (this.#visionCache.size >= VISION_CACHE_MAX_ENTRIES) {
      this.#visionCache.delete(this.#visionCache.keys().next().value);
    }
    this.#visionCache.set(model, Date.now() + VISION_CACHE_TTL_MS);
  }

  async chatCompletion(body, { signal, timeoutMs = this.timeoutMs } = {}) {
    const result = await this.request('/chat/completions', {
      signal,
      timeoutMs,
      body: { ...body, stream: false },
    });
    if (signal?.aborted) throw cancelled();
    const choice = result.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new LMStudioError('empty_reply', 'LM Studio 未返回可用的正文回复，请检查模型或增加生成上限');
    }
    return { content, truncated: choice.finish_reason === 'length' };
  }
}

module.exports = { LMStudioApi, LMStudioError, cancelled, normalizeBaseUrl };
