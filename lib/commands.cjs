'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { Argv, h } = require('koishi');
const { fetchImage } = require('./media.cjs');
const { openSession } = require('./sessions.cjs');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// HTTP and filesystem errors may contain prompts, absolute paths or upstream diagnostics.
function commandError(err) {
  if (err.code === 'lmstudio_http') {
    if (/context (?:window|length)/i.test(err.message)) {
      return '本次对话超过模型的上下文上限，请缩短输入或使用 /lm.new 开启新话题。';
    }
    return 'LM Studio 拒绝了本次请求，请检查模型设置或在本机查看服务日志。';
  }
  if (err.syscall || err.path) return '无法读写本地数据，请检查目录权限和可用空间。';
  return err.message;
}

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

function commandScope(ctx, config) {
  // Existing raw user IDs can contain colons. Never reinterpret them as another account's UID.
  const users = new Set((config.allowedUsers || []).map(id => id.trim()));
  const uids = new Set((config.allowedUids || []).map(id => id.trim()));
  const unrestricted = users.has('*') || (!users.size && !uids.size);
  return ctx.intersect(s =>
    !s.event?.user?.isBot
    && (!s.selfId || s.userId !== s.selfId)
    && Boolean(s.userId) && (unrestricted || users.has(s.userId) || uids.has(s.uid))
    && (s.isDirect || (config.groupChat && s.stripped?.atSelf)));
}

// Keep Koishi parser and help compatibility local to commands registered by this plugin.
function installCommandHooks(ctx, scope, owned, signal) {
  // An option provider (notably help) can rebind a command to its own temporary
  // context. Reacquire our command once the provider has registered its disposers.
  ctx.on('command-updated', cmd => {
    if (!owned.has(cmd)) return;
    queueMicrotask(() => {
      if (!signal.aborted && ctx.$commander.get(cmd.name) === cmd) scope.command(cmd.name);
    });
  });

  // Only tokenize the command name. The leading separator keeps the entire prompt
  // in the greedy el argument, including -h, --help, images and literal $(...).
  ctx.before('parse', content => {
    const match = /^(\/?lm)(\s[\s\S]*)$/i.exec(content);
    if (!match) return;
    const argv = Argv.parse(match[1]);
    argv.tokens.push({ content: match[2], quoted: false, inters: [], terminator: '' });
    return argv;
  });
}

function registerCommands(ctx, { client, root, config, presets, skills }) {
  // Koishi reuses same-name commands, including aliases. Never patch another plugin's command.
  for (const name of ['lm', 'lm.stop', 'lm.models', 'lm.model', 'lm.new', 'lm.preset', 'lm.skill']) {
    if (ctx.$commander.get(name) || ctx.$commander.get('/' + name)) {
      ctx.logger('lmstudio').warn('命令 %s 或其别名已被占用，本插件仅启用 lmstudio 服务。', name);
      return;
    }
  }
  const scope = commandScope(ctx, config);
  const owned = new Set();
  const busy = new Set();
  const inflight = new Map();
  const controller = new AbortController();
  ctx.on('dispose', () => controller.abort());
  installCommandHooks(ctx, scope, owned, controller.signal);

  function command(name, description, run, { lock = true, stateful = true } = {}) {
    const cmd = scope.command(name, description, { captureQuote: false }).alias('/' + name.split(' ')[0]);
    owned.add(cmd);
    cmd.action(async ({ session }, arg) => {
      // Check the original scope before accessing files or starting any work.
      if (!scope.filter(session) || controller.signal.aborted) return;
      const owner = hash([session.platform, session.selfId, session.userId, session.channelId]);
      const shouldLock = typeof lock === 'function' ? lock(arg) : lock;
      if (shouldLock && busy.has(owner)) return '上一条本地请求仍在处理，请稍后重试或使用 /lm.stop 中止。';
      if (shouldLock) busy.add(owner);
      try {
        const current = stateful ? openSession(root, owner, client.baseUrl) : undefined;
        const value = typeof arg === 'string' ? arg.trim() : arg;
        const result = await run({ session, owner, ...current }, value);
        if (!controller.signal.aborted && result) return h.escape(result);
      } catch (err) {
        if (!controller.signal.aborted) return h.escape(commandError(err));
      } finally {
        if (shouldLock) busy.delete(owner);
      }
    });
  }

  command('lm [prompt:el]', '与本机 LM Studio 对话，可附带参考图片', async ({ session, owner, state, topicFor, needsSave, save }, prompt) => {
    const task = new AbortController();
    inflight.set(owner, task);
    const signal = AbortSignal.any([controller.signal, task.signal]);
    const selected = state.model || client.model;
    try {
      const input = await inputFor(session, prompt, client, signal);
      const model = selected || await client.resolveModel('', signal);
      const presetName = state.preset === undefined ? config.defaultPreset : state.preset;
      const topic = topicFor(model);
      const id = session.messageId ? hash([owner, topic, model, session.messageId]) : randomUUID();
      const reply = await client.chat({
        id,
        conversation: [owner, topic],
        model,
        input,
        preset: presetName ? presets.read(presetName) : undefined,
        skill: state.skill ? skills.read(state.skill) : undefined,
        signal,
      });
      if (signal.aborted) return;
      if (needsSave) save();
      return reply.text;
    } catch (err) {
      // A selected model can disappear between turns. Check the list only to diagnose a rejection.
      if (!signal.aborted && selected && (err.code === 'lmstudio_http' || err.code === 'lmstudio_unsupported')) {
        try { await client.resolveModel(selected, signal); }
        catch (lookupError) {
          if (lookupError.code === 'lmstudio_model') throw lookupError;
        }
      }
      // Only /lm.stop replies to a cancellation, including during download or discovery.
      if (signal.aborted) return;
      throw err;
    } finally {
      if (inflight.get(owner) === task) inflight.delete(owner);
    }
  });

  command('lm.stop', '中止当前进行中的本地对话请求', ({ owner }) => {
    const task = inflight.get(owner);
    if (!task) return '当前没有进行中的本地请求。';
    if (task.signal.aborted) return;
    task.abort();
    return '已停止本次请求。';
  }, { lock: false, stateful: false });

  command('lm.models', '列出可用的本地聊天模型', async () =>
    (await client.models(controller.signal)).join('\n') || '尚无可用聊天模型。', { lock: false, stateful: false });

  command('lm.model [id:text]', '查看或选择当前会话的模型', async ({ state, save }, id) => {
    const model = await client.resolveModel(id || state.model || client.model, controller.signal);
    if (id) { state.model = model; save(); }
    return '当前模型：' + model;
  }, { lock: id => Boolean(id?.trim()) });

  command('lm.new', '清理当前模型的历史与图片并开始新话题', async ({ owner, state, topicFor, save }) => {
    const model = state.model || client.model || await client.resolveModel('', controller.signal);
    client.clearHistory([owner, topicFor(model)], model);
    state.topics[model] = randomUUID();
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
