# Koishi LM Studio

在 Koishi 中接入本机 LM Studio 进行连续对话和图片问答的轻量插件，同时提供简洁的 `ctx.lmstudio` 服务供其他插件调用。依赖 Node.js 20.3+、Koishi 4.18+ 及本机已启动的 LM Studio API 服务。

## 安装与快速开始

在 Koishi 实例目录通过 npm 安装，或从 GitHub Release 下载 `.tgz` 离线安装：

```bash
npm install koishi-plugin-lmstudio
```

启用插件后即可在私聊中使用 `/lm` 对话（默认连接 `http://127.0.0.1:1234/v1`；当 LM Studio 仅加载单个聊天模型时无需手动选择模型）：

```yaml
plugins:
  lmstudio:
    baseUrl: http://127.0.0.1:1234/v1
    allowedUsers: [] # 留空或填 * 表示不限制账号；可填写账号 ID 列表限制使用范围
    groupChat: false # 设为 true 后支持在群聊中 @机器人 使用
```

> 出于安全限制，`baseUrl` 仅允许本机回环 HTTP 地址（`127.0.0.1`、`localhost`、`[::1]`）且路径为 `/v1`。

## 命令说明

命令同时支持带或不带 `/` 前缀调用（如 `/lm` 与 `lm`）：

| 命令 | 功能 |
| --- | --- |
| `/lm.models` | 列出可用的本地聊天模型（自动过滤 embedding 模型） |
| `/lm.model [模型编号]` | 查看或切换当前会话模型；单模型环境无需手动指定 |
| `/lm <消息>` | 开始或继续对话，可附带图片或引用原消息；保留 `-`/`--` 与 `<...>` 文本 |
| `/lm.stop` | 中止当前进行中的本地对话或图片下载请求 |
| `/lm.new` | 清理当前模型会话并切换新话题，保留已选模型、预设和技能 |
| `/lm.preset [名称]` | 列出或切换预设（支持 `lmstudio/名称` 桌面预设）；传入 `off` 关闭 |
| `/lm.skill [名称]` | 列出或切换本地 `SKILL.md` 技能文本；传入 `off` 关闭 |

### 使用说明

- **会话与持久化**：按 `平台 + 机器人 + 用户 + 频道 + 话题 + 模型 + 服务地址` 隔离，历史记录与图片资产保存在 `data/lmstudio-plugin/history`，重启后自动延续。
- **引用与图片**：引用消息中的文本与图片会自动合并到本次输入前且不重复；图片直接在内存中完成校验与流转，视觉模型推理前通过 LM Studio `/api/v1/models` 校验 `vision` 能力。
- **并发与中止**：同一会话同时只允许一个生成或状态修改；生成过程中仍可调用 `/lm.models`、`/lm.stop` 及无参查询命令。
- **预设与技能**：
  - Markdown 预设放在 `presets/<名称>.md`（UTF-8，最多 8000 字）。
  - 配置 `presetsDir` 后自动读取 LM Studio 桌面端 `*.preset.json`（系统提示词与采样参数），列表中显示为 `lmstudio/<名称>`。
  - 本地技能放在 `skills/<技能名>/SKILL.md`（或自定义 `skillsDir`），需包含 `name` 与 `description` YAML 头，正文仅作指令文本注入，不赋予本机工具执行权限。

## 配置项

目录路径（`dataDir`、`presetsDir`、`skillsDir`）均支持 `~/` 开头，相对路径基于 `ctx.baseDir` 解析。

| 配置项 | 类型 | 默认值 / 范围 | 说明 |
| --- | --- | --- | --- |
| `baseUrl` | `string` | `http://127.0.0.1:1234/v1` | 本机 LM Studio API 地址（仅限回环 HTTP 与 `/v1`） |
| `apiKey` | `string` | `''` | 启用 LM Studio Bearer 认证时填写 |
| `model` | `string` | `''` | 默认模型编号；留空时单模型自动选择 |
| `enableCommands` | `boolean` | `true` | 是否注册 `/lm` 系列命令；关闭时仅提供 `ctx.lmstudio` 服务 |
| `allowedUsers` | `string[]` | `[]` | 允许使用命令的用户 ID 白名单；留空或填 `*` 不限制账号 |
| `groupChat` | `boolean` | `false` | 是否允许在群聊中 `@机器人` 触发命令 |
| `dataDir` | `string` | `data/lmstudio-plugin` | 会话、历史、预设与默认技能的数据目录 |
| `presetsDir` | `string` | `''` | 可选的 LM Studio 桌面 `*.preset.json` 目录 |
| `defaultPreset` | `string` | `''` | 默认采用的预设名称 |
| `skillsDir` | `string` | `''` | 可选的自定义 `SKILL.md` 技能目录 |
| `maxTokens` | `number` | `2048`（`1..32768`） | 单次生成最大 token 上限（与桌面预设同时存在时取较小值） |
| `historyTurns` | `number` | `20`（`1..100`） | 上下文保留的最大对话轮数 |
| `historyChars` | `number` | `12000`（`1500..256000`） | 系统提示、历史与本次输入的字符总预算 |
| `historyImages` | `number` | `4`（`1..100`） | 上下文中最多保留的图片数量 |
| `historyImageBytes` | `number` | `20971520`（20 MiB） | 上下文中图片总字节上限 |
| `maxImageBytes` | `number` | `10485760`（10 MiB） | 单张输入图片字节上限 |
| `timeoutMs` | `number` | `300000`（`>= 1000`） | 单次生成超时毫秒数 |

## 作为 Koishi 服务使用（`ctx.lmstudio`）

插件通过 `ctx.lmstudio` 暴露服务并附带 [`index.d.ts`](index.d.ts) 类型声明，其他插件声明 `inject: ['lmstudio']` 后即可直接调用：

```ts
// 无状态单次调用（省略 model 时单模型自动选择）
const reply = await ctx.lmstudio.chat({ input: '介绍一下 Koishi' });
console.log(reply.text);

// 带多轮历史与图片调用
const visionReply = await ctx.lmstudio.chat({
  conversation: ['user-1', 'topic-1'],
  model: 'qwen2.5-vl-7b',
  input: [
    { type: 'text', text: '图里是什么？' },
    { type: 'image', bytes: pngBuffer },
  ],
});

// 基于自定义参数创建子客户端（默认继承插件配置，并在切换端口时隔离 apiKey）
const custom = ctx.lmstudio.createClient({ baseUrl: 'http://127.0.0.1:1235/v1' });
const models = await custom.models();
```

服务方法一览：
- `ctx.lmstudio.models(signal?)`：获取可用聊天模型列表。
- `ctx.lmstudio.resolveModel(selected?, signal?)`：校验或解析默认模型。
- `ctx.lmstudio.chat(request)`：执行单轮无状态或带 `conversation` 的持久化多轮对话，返回 `{ text, truncated, model }`。
- `ctx.lmstudio.clearHistory(conversation, model?)` 清理指定会话在该服务地址下的历史与图片。省略模型时使用客户端默认模型。客户端采用自动选模时，会根据已保存的会话记录清理各模型的历史。如果历史文件损坏，请显式传入对应的模型编号。
  同一 Node.js 进程内，清理前已发起的请求仍可返回回复，清理范围内的旧请求不会写回历史。
- `ctx.lmstudio.config`：只读有效配置元数据（不含 `apiKey`），供下游插件直接读取模型、预设与预算配置。
- `ctx.lmstudio.presets`：只读预设访问器（`list()`、`read(name)`、`listDesktop()`、`readDesktop(name)`），供下游插件直接复用本机预设。
- `ctx.lmstudio.createClient(options?)`：创建绑定插件生命周期（`dispose` 时自动取消请求）的客户端实例。

## 模块结构

- `index.cjs` / `index.d.ts`：Koishi 插件入口、配置 Schema 与 `ctx.lmstudio` 服务封装
- `lib/api.cjs`：纯 LM Studio HTTP 协议层与错误归一化（不涉及文件系统）
- `lib/media.cjs`：图片 SSRF 防护、DNS 固定连接、格式嗅探与内存解码
- `lib/history.cjs`：会话历史原子持久化、图片内容寻址存储、预算裁剪与单会话串行锁
- `lib/chat.cjs`：高层 `LMStudioClient` 编排层
- `lib/presets.cjs`：Markdown 预设与 LM Studio 桌面 `*.preset.json` 读取
- `lib/skills.cjs`：`SKILL.md` YAML frontmatter 解析与指令封装
- `lib/commands.cjs`：Koishi `/lm` 命令路由层
- `lib/storage.cjs`：原子文件读写与安全 JSON 读取工具

## 安全边界

- **防 SSRF 与格式校验**：远端图片请求在每次 DNS 解析与重定向前拦截私有/回环/链路本地（含带 Zone ID、短前缀 `0000::/8`、ORCHID 等非公网 IPv6）/保留地址，并固定校验后的解析 IP 连接；仅接受 PNG、JPEG、GIF、WebP，拒绝 SVG 与符号链接。
- **体积与长度保护**：聊天响应体上限 1 MiB JSON（模型列表 4 MiB），最终回复上限 65,536 字符；超出预算时按整轮问答淘汰并清理无引用图片。

## 开发与发布

```bash
npm ci
npm test
npm pack --dry-run
```

推送到 `main` 或提交 PR 时，GitHub Actions 会自动在 Node 20/22 运行测试、打包并在独立 Koishi 实例中验收安装；推送匹配 `package.json` 版本的 `vX.Y.Z` 标签后自动发布 GitHub Release，并通过 npm Trusted Publishing（OIDC 免密钥，兼容 `NPM_TOKEN` 回退）幂等发布到 npm。请在 npm 包设置中绑定本仓库与 `release.yml` 工作流。
