'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { h } = require('koishi');
const { downloadImage } = require('./image.cjs');
const { writeJson } = require('./state.cjs');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function inputFor(session, prompt, dir, local) {
  const quote = session.quote || session.event?.message?.quote;
  const quoted = quote?.elements || (quote?.content && h.parse(quote.content)) || [];
  const elements = [...quoted, ...h.parse(prompt || '')];
  const input = [];
  let images = 0, remaining = local.historyImageBytes;
  for (const el of elements) {
    if (el.type === 'text' && el.attrs.content?.trim()) input.push({ type: 'text', text: el.attrs.content.trim() });
    if (!['img', 'image'].includes(el.type)) continue;
    if (++images > local.historyImages) throw Error('图片数量超出本地模型的上下文上限。');
    const image = await downloadImage(el.attrs.src || el.attrs.url, dir, { maxBytes: Math.min(local.maxImageBytes, remaining) });
    remaining -= image.size;
    const file = 'input-' + images + '.' + image.ext;
    fs.renameSync(image.file, path.join(dir, file));
    input.push({ type: 'image', file, size: image.size, mime: image.mime });
  }
  if (!input.length) throw Error('用法：/lm 消息，可附带图片。使用 /lm.models 查看可用模型。');
  return input;
}

function registerCommands(ctx, { local, root, config, presets, skills }) {
  const allowed = new Set(config.allowedUsers);
  const active = new Set();
  const controller = new AbortController();
  ctx.on('dispose', () => controller.abort());
  const scope = ctx.intersect(s => s.userId && (allowed.has('*') || allowed.has(s.userId))
    && (s.isDirect || (config.groupChat && s.stripped?.appel)));

  function command(name, description, run) {
    scope.command(name, description).alias('/' + name.split(' ')[0]).action(async ({ session }, arg) => {
      const owner = hash([session.platform, session.selfId, session.userId, session.channelId]);
      if (active.has(owner)) return '上一条本地请求仍在处理，请稍后重试。';
      active.add(owner);
      try {
        const file = path.join(root, 'sessions', owner + '.json');
        const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { topic: 'default' };
        const save = () => writeJson(file, state);
        return h.escape(await run({ session, owner, state, save }, arg?.trim()));
      } catch (err) { return h.escape(err.message); }
      finally { active.delete(owner); }
    });
  }
  command('lm [prompt:text]', '与本机 LM Studio 对话，可附带参考图片', async ({ session, owner, state }, prompt) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koishi-lmstudio-'));
    try {
      const input = await inputFor(session, prompt, dir, local);
      const model = await local.resolveModel(state.model || local.model);
      const preset = state.preset === undefined ? config.defaultPreset : state.preset;
      const job = { id: session.messageId ? hash([owner, state.topic, model, session.messageId]) : randomUUID(),
        dir, owner, conversation: session.channelId, sessionId: state.topic, model, input,
        preset: preset ? presets.read(preset) : undefined, skill: state.skill ? skills.read(state.skill) : undefined };
      return (await local.run(job, { signal: controller.signal }))[0].text;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  command('lm.models', '列出可用的本地聊天模型', async () => (await local.models()).join('\n') || '尚无可用聊天模型。');
  command('lm.model [id:text]', '查看或选择当前会话的模型', async ({ state, save }, id) => {
    const model = await local.resolveModel(id || state.model || local.model);
    if (id) { state.model = model; save(); }
    return '当前模型：' + model;
  });
  command('lm.new', '开启新的本地对话', ({ state, save }) => {
    state.topic = randomUUID(); save(); return '已开启新的本地对话。';
  });
  command('lm.preset [name:text]', '列出、选择预设，off 关闭', ({ state, save }, name) => {
    if (!name) return '当前预设：' + ((state.preset ?? config.defaultPreset) || '未启用') + '\n' + presets.list().join('\n');
    state.preset = name === 'off' ? '' : presets.read(name).name;
    save(); return '当前预设：' + (state.preset || '未启用');
  });
  command('lm.skill [name:text]', '列出、选择本机技能文本，off 关闭', ({ state, save }, name) => {
    if (!name) return '当前技能：' + (state.skill || '未启用') + '\n' + skills.list().skills.map(s => s.name).join('\n');
    state.skill = name === 'off' ? '' : skills.read(name).name;
    save(); return '当前技能：' + (state.skill || '未启用');
  });
}
module.exports = { registerCommands };
