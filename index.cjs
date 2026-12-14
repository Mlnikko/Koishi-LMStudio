'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Context, Schema } = require('koishi');
const { normalizeBaseUrl } = require('./lib/api.cjs');
const { LMStudioClient } = require('./lib/chat.cjs');
const { LIMITS } = require('./lib/limits.cjs');
const { Presets, readDesktopPresets, readDesktopPreset } = require('./lib/presets.cjs');
const { Skills } = require('./lib/skills.cjs');
const { registerCommands } = require('./lib/commands.cjs');

exports.name = 'lmstudio';

const integer = ([min, max, fallback]) => Schema.number().step(1).min(min).max(max).default(fallback);

exports.Config = Schema.object({
  baseUrl: Schema.string().default('http://127.0.0.1:1234/v1').description('本机 LM Studio API 地址（仅限回环 HTTP 与 /v1 路径）。'),
  apiKey: Schema.string().role('secret').default('').description('启用 LM Studio 认证时填写。'),
  model: Schema.string().default('').description('默认使用的模型编号；留空时仅有一个可见聊天候选才自动选择。'),
  enableCommands: Schema.boolean().default(true).description('启用 /lm 系列聊天命令；关闭时仅提供 ctx.lmstudio 服务。'),
  allowedUsers: Schema.array(Schema.string().pattern(/\S/)).default([]).description('跨平台匹配完整账号 ID。填 * 或两份名单都为空时允许所有账号。'),
  allowedUids: Schema.array(Schema.string().pattern(/^[^:\s]+:\S.*$/)).default([]).description('指定平台的账号，格式为 平台:完整账号 ID。命中任一名单即可使用命令。'),
  groupChat: Schema.boolean().default(false).description('允许在群内显式 @ 机器人使用 /lm 系列命令。'),
  dataDir: Schema.string().pattern(/\S/).default('data/lmstudio-plugin').description('会话、历史、预设与默认技能的数据目录。'),
  presetsDir: Schema.string().default('').description('可选的 LM Studio 桌面 *.preset.json 目录。'),
  defaultPreset: Schema.string().default('').description('聊天命令的默认预设名称。服务调用方需显式传入预设。'),
  skillsDir: Schema.string().default('').description('可选的本地 SKILL.md 技能目录。'),
  maxTokens: integer(LIMITS.maxTokens).description('单次生成最大 token 上限。'),
  historyTurns: integer(LIMITS.historyTurns).description('上下文保留的对话轮数上限。'),
  historyChars: integer(LIMITS.historyChars).description('系统提示、历史与本次输入的字符总预算。'),
  historyImages: integer(LIMITS.historyImages).description('上下文中保留的图片数量上限。'),
  historyImageBytes: integer(LIMITS.historyImageBytes).description('上下文中的图片总字节上限（默认 20 MiB）。'),
  maxImageBytes: integer(LIMITS.maxImageBytes).description('单张输入图片字节上限（默认 10 MiB）。'),
  timeoutMs: integer(LIMITS.timeoutMs).description('单次生成超时毫秒数。'),
});

const combineSignal = (base, extra) => extra ? AbortSignal.any([base, extra]) : base;
const resolveDir = (baseDir, dir) => /^~[\\/]/.test(dir)
  ? path.resolve(os.homedir(), dir.slice(2))
  : path.resolve(baseDir || process.cwd(), dir);

function createClient(options = {}) {
  return new LMStudioClient(options);
}

exports.createClient = createClient;

exports.apply = (ctx, config = {}) => {
  const root = resolveDir(ctx.baseDir, config.dataDir || 'data/lmstudio-plugin');
  const desktopPresetsDir = config.presetsDir ? resolveDir(ctx.baseDir, config.presetsDir) : '';
  const client = createClient({ ...config, root });
  const presets = new Presets(path.join(root, 'presets'), desktopPresetsDir, { createDir: config.enableCommands !== false });
  const lifetime = new AbortController();
  ctx.on('dispose', () => lifetime.abort());

  const wrap = target => ({
    models: signal => target.models(combineSignal(lifetime.signal, signal)),
    resolveModel: (selected, signal) => target.resolveModel(selected, combineSignal(lifetime.signal, signal)),
    chat: request => target.chat({ ...request, signal: combineSignal(lifetime.signal, request?.signal) }),
    clearHistory: (conversation, model) => target.clearHistory(conversation, model),
  });

  const serviceConfig = Object.freeze({
    baseUrl: client.baseUrl,
    model: client.model,
    defaultPreset: config.defaultPreset || '',
    presetsDir: desktopPresetsDir,
    maxTokens: client.maxTokens,
    historyTurns: client.history.historyTurns,
    historyChars: client.history.historyChars,
    historyImages: client.historyImages,
    historyImageBytes: client.historyImageBytes,
    maxImageBytes: client.maxImageBytes,
    timeoutMs: client.timeoutMs,
  });

  const presetService = Object.freeze({
    list: () => presets.list(),
    read: name => presets.read(name),
    listDesktop: () => readDesktopPresets(desktopPresetsDir).map(preset => preset.name),
    readDesktop: name => readDesktopPreset(name, desktopPresetsDir),
  });

  const service = {
    ...wrap(client),
    config: serviceConfig,
    presets: presetService,
    createClient(options = {}) {
      const defined = Object.fromEntries(Object.entries(options || {}).filter(([, value]) => value !== undefined));
      const settings = { ...config, root, ...defined };
      if (normalizeBaseUrl(settings.baseUrl) !== client.baseUrl && !Object.hasOwn(defined, 'apiKey')) {
        settings.apiKey = '';
      }
      return wrap(createClient(settings));
    },
  };
  Object.defineProperty(service, Context.current, { value: ctx, enumerable: false });
  ctx.set('lmstudio', service);

  if (config.enableCommands === false) return;
  const skillsDir = config.skillsDir ? resolveDir(ctx.baseDir, config.skillsDir) : path.join(root, 'skills');
  if (!config.skillsDir) fs.mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  registerCommands(ctx, { config, client, root, presets, skills: new Skills(skillsDir) });
};
