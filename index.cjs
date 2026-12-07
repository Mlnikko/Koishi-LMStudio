'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Schema } = require('koishi');
const { LMStudioBridge } = require('./lib/client.cjs');
const { readLMStudioPresets } = require('./lib/lmstudio-presets.cjs');
const { Presets, readDesktopPreset, validatePresetSnapshot } = require('./lib/presets.cjs');
const { Skills } = require('./lib/skills.cjs');
const { registerCommands } = require('./lib/commands.cjs');

exports.name = 'lmstudio';
const integer = (min, max) => Schema.number().step(1).min(min).max(max);
exports.Config = Schema.object({
  baseUrl: Schema.string().description('本机 LM Studio API，默认 http://127.0.0.1:1234/v1。'),
  apiKey: Schema.string().role('secret').description('启用 LM Studio 认证时填写。'),
  model: Schema.string().description('独立聊天的默认模型编号。'),
  allowedUsers: Schema.array(Schema.string()).default([]).description('可使用 /lm 的账号 ID，* 表示全部。留空时仅提供插件服务。'),
  groupChat: Schema.boolean().default(false).description('允许白名单用户在群内 @ 机器人使用 /lm。'),
  dataDir: Schema.string().description('独立聊天的数据目录，默认 data/lmstudio-plugin。'),
  presetsDir: Schema.string().description('可选的 LM Studio 桌面预设目录。'),
  defaultPreset: Schema.string().description('独立聊天默认采用的预设名称。'),
  skillsDir: Schema.string().description('可选的本地 SKILL.md 库目录。'),
  maxTokens: integer(1, 32768).description('单次生成上限，默认 2048。'),
  historyTurns: integer(1, 100).description('保留的对话轮数，默认 20。'),
  historyChars: integer(1500, 256000).description('历史与本次输入的字符预算，默认 12000。'),
  historyImages: integer(1, 100).description('上下文中的图片数量上限，默认 4。'),
  historyImageBytes: integer(1, 2147483647).description('上下文中的图片总字节上限，默认 20 MiB。'),
  maxImageBytes: integer(1, 2147483647).description('单张输入图片字节上限，默认 10 MiB。'),
  timeoutMs: integer(1000, 2147483647).description('生成超时毫秒数，默认 300000。'),
});

function createClient(options) {
  const url = new URL(options.baseUrl || 'http://127.0.0.1:1234/v1');
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname.replace(/\/$/, '') !== '/v1')
    throw Error('LM Studio 地址必须是本机 HTTP 回环地址和 /v1 路径。');
  return new LMStudioBridge({ ...options, baseUrl: url.href.replace(/\/$/, '') });
}
exports.createClient = createClient;
exports.apply = (ctx, config) => {
  const resolve = dir => /^~[\\/]/.test(dir) ? path.resolve(os.homedir(), dir.slice(2)) : path.resolve(ctx.baseDir || process.cwd(), dir);
  const root = resolve(config.dataDir || 'data/lmstudio-plugin');
  const local = createClient({ ...config, root });
  const lifetime = new AbortController();
  ctx.on('dispose', () => lifetime.abort());
  ctx.set('lmstudio', {
    desktopPresets: {
      list: dir => readLMStudioPresets(config.presetsDir ? resolve(config.presetsDir) : dir).map(p => p.name),
      read: (name, dir) => readDesktopPreset(name, config.presetsDir ? resolve(config.presetsDir) : dir),
      validate: validatePresetSnapshot,
    },
    models: () => local.models(),
    createClient(options = {}) {
      const settings = { ...config, root, ...options };
      if (config.baseUrl) {
        if (settings.baseUrl?.replace(/\/$/, '') !== local.baseUrl) settings.apiKey = '';
        settings.baseUrl = local.baseUrl;
      }
      if (config.apiKey !== undefined) settings.apiKey = config.apiKey;
      settings.model = options.model || config.model;
      const client = createClient(settings);
      return {
        models: () => client.models(),
        resolveModel: selected => client.resolveModel(selected || client.model),
        run(job, run = {}) {
          const signal = run.signal ? AbortSignal.any([lifetime.signal, run.signal]) : lifetime.signal;
          return client.run(job, { ...run, signal });
        },
      };
    },
  });
  if (!config.allowedUsers?.length) return;
  const skillsDir = config.skillsDir ? resolve(config.skillsDir) : path.join(root, 'skills');
  if (!config.skillsDir) fs.mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const presets = new Presets(path.join(root, 'presets'), config.presetsDir && resolve(config.presetsDir));
  registerCommands(ctx, { config, local, root, presets, skills: new Skills(skillsDir) });
};
