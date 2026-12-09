'use strict';
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { h } = require('koishi');
const { fetchImage } = require('./media.cjs');
const { readJsonFile, writeJson } = require('./storage.cjs');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function flattenElements(list, out = []) {
  for (const el of list || []) {
    if (!el || typeof el !== 'object') continue;
    out.push(el);
    if (Array.isArray(el.children) && el.children.length) flattenElements(el.children, out);
  }
  return out;
}

async function inputFor(session, prompt, client, signal) {
  const quote = session.quote || session.event?.message?.quote;
  const quoted = quote?.elements?.length ? quote.elements : (quote?.content ? h.parse(quote.content) : []);
  const promptElements = Array.isArray(prompt) ? prompt : h.parse(prompt || '');
  const elements = flattenElements([...quoted, ...promptElements]);
  const input = [];
  let images = 0;
  let remaining = client.historyImageBytes;
  for (const el of elements) {
    if (el.type === 'text' && el.attrs?.content?.trim()) {
      input.push({ type: 'text', text: el.attrs.content.trim() });
    }
    if (!['img', 'image'].includes(el.type)) continue;
    if (++images > client.historyImages) throw Error('图片数量超出本地模型的上下文上限。');
    if (remaining <= 0) throw Error('图片总大小超出本地模型的上下文上限。');
    const image = await fetchImage(el.attrs?.src || el.attrs?.url, {
      maxBytes: Math.min(client.maxImageBytes, remaining),
      signal,
    });
    remaining -= image.size;
    input.push({ type: 'image', bytes: image.bytes });
  }
  if (!input.length) throw Error('用法：/lm 消息，可附带图片。使用 /lm.models 查看可用模型。');
  return input;
}

function readState(file) {
  const invalidError = () => Error('本地会话状态文件损坏，请删除状态文件或重新初始化后重试。');
  const value = readJsonFile(file, { missing: null, invalidError });
  if (value === null) return { topic: 'default' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidError();
  return { topic: 'default', ...value };
}

function registerCommands(ctx, { client, root, config, presets, skills }) {
  const allowed = new Set((config.allowedUsers || []).map(v => String(v || '').trim()).filter(Boolean));
  const isAllowed = userId => Boolean(userId) && (!allowed.size || allowed.has('*') || allowed.has(userId));
  const busy = new Set();
  const inflight = new Map();
  const controller = new AbortController();
  ctx.on('dispose', () => {
    controller.abort();
    for (const task of inflight.values()) task.abort();
  });

  const scope = ctx.intersect(s =>
    !s.event?.user?.isBot
    && (!s.selfId || s.userId !== s.selfId)
    && isAllowed(s.userId)
    && (s.isDirect || (config.groupChat && s.stripped?.appel)));

  function command(name, description, run, { lock = true, stateful = true, config: commandConfig } = {}) {
    return scope.command(name, description, commandConfig).alias('/' + name.split(' ')[0]).action(async ({ session }, arg) => {
      const owner = hash([session.platform, session.selfId, session.userId, session.channelId]);
      const shouldLock = typeof lock === 'function' ? lock(arg) : lock;
      if (shouldLock && busy.has(owner)) return '上一条本地请求仍在处理，请稍后重试或使用 /lm.stop 中止。';
      if (shouldLock) busy.add(owner);
      try {
        let state;
        let save;
        if (stateful) {
          const file = path.join(root, 'sessions', owner + '.json');
          state = readState(file);
          save = () => writeJson(file, state);
        }
        const value = typeof arg === 'string' ? arg.trim() : arg;
        return h.escape(await run({ session, owner, state, save }, value));
      } catch (err) {
        return h.escape(err.message);
      } finally {
        if (shouldLock) busy.delete(owner);
      }
    });
  }

  const lmCmd = command('lm [prompt:el]', '与本机 LM Studio 对话，可附带参考图片', async ({ session, owner, state, save }, prompt) => {
    const task = new AbortController();
    inflight.set(owner, task);
    const signal = AbortSignal.any([controller.signal, task.signal]);
    const selected = state.model || client.model;
    try {
      const input = await inputFor(session, prompt, client, signal);
      const model = selected || await client.resolveModel('', signal);
      const presetName = state.preset === undefined ? config.defaultPreset : state.preset;
      const id = session.messageId ? hash([owner, state.topic, model, session.messageId]) : randomUUID();
      const reply = await client.chat({
        id,
        conversation: [owner, state.topic],
        model,
        input,
        preset: presetName ? presets.read(presetName) : undefined,
        skill: state.skill ? skills.read(state.skill) : undefined,
        signal,
      });
      const models = Array.isArray(state.models) ? state.models : [];
      if (!models.includes(reply.model)) {
        state.models = [...models, reply.model];
        save();
      }
      return reply.text;
    } catch (err) {
      // A selected model can disappear between turns. Check the list only to diagnose a rejection.
      if (selected && (err.code === 'lmstudio_http' || err.code === 'lmstudio_unsupported')) {
        try { await client.resolveModel(selected, signal); }
        catch (lookupError) {
          if (lookupError.code === 'lmstudio_model' || lookupError.code === 'cancelled') throw lookupError;
        }
      }
      throw err;
    } finally {
      if (inflight.get(owner) === task) inflight.delete(owner);
    }
  }, { config: { captureQuote: false, strictOptions: true } });

  // Prevent @koishijs/plugin-help from intercepting literal `-h`/`--help` prompts passed to `/lm`.
  // Must return undefined because Koishi's before('parse') runs via bail().
  const stripHelpOption = () => { lmCmd.removeOption('help'); };
  stripHelpOption();
  ctx.on('command-added', stripHelpOption);
  ctx.on('ready', stripHelpOption);
  ctx.before('parse', stripHelpOption);

  command('lm.stop', '中止当前进行中的本地对话请求', ({ owner }) => {
    const task = inflight.get(owner);
    if (!task) return '当前没有进行中的本地请求。';
    task.abort();
    return '已发送停止请求。';
  }, { lock: false, stateful: false });

  command('lm.models', '列出可用的本地聊天模型', async () =>
    (await client.models(controller.signal)).join('\n') || '尚无可用聊天模型。', { lock: false, stateful: false });

  command('lm.model [id:text]', '查看或选择当前会话的模型', async ({ state, save }, id) => {
    const model = await client.resolveModel(id || state.model || client.model, controller.signal);
    if (id) { state.model = model; save(); }
    return '当前模型：' + model;
  }, { lock: id => Boolean(id?.trim()) });

  command('lm.new', '开启新的本地对话', ({ owner, state, save }) => {
    const usedModels = new Set([
      ...(Array.isArray(state.models) ? state.models : []),
      state.model,
      client.model,
    ].filter(Boolean));
    for (const model of usedModels) {
      client.clearHistory([owner, state.topic], model);
    }
    state.topic = randomUUID();
    state.models = [];
    save();
    return '已开启新的本地对话。';
  });

  command('lm.preset [name:text]', '列出、选择预设，off 关闭', ({ state, save }, name) => {
    if (!name) return ['当前预设：' + ((state.preset ?? config.defaultPreset) || '未启用'), ...presets.list()].join('\n');
    state.preset = /^off$/i.test(name) ? '' : presets.read(name).name;
    save();
    return '当前预设：' + (state.preset || '未启用');
  }, { lock: name => Boolean(name?.trim()) });

  command('lm.skill [name:text]', '列出、选择本机技能文本，off 关闭', ({ state, save }, name) => {
    if (!name) {
      const { skills: items, invalid } = skills.list();
      const lines = ['当前技能：' + (state.skill || '未启用'), ...items.map(s => s.name)];
      if (invalid.length) lines.push('以下技能目录格式无效，已跳过：' + invalid.join('、'));
      return lines.join('\n');
    }
    state.skill = /^off$/i.test(name) ? '' : skills.read(name).name;
    save();
    return '当前技能：' + (state.skill || '未启用');
  }, { lock: name => Boolean(name?.trim()) });
}

module.exports = { registerCommands };
