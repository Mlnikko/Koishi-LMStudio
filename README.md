# Koishi LM Studio

在 Koishi 中通过本机 LM Studio 连续对话、看图，或向其他插件提供 `ctx.lmstudio` 服务。可独立使用，无需 Bridge。两个插件分别管理授权和数据，本插件不会导入主桥的配置或旧任务。

**从 0.1.3 或更早版本升级前请先停用插件，备份插件配置和整个 `dataDir`，沿用原服务地址启动。** 本版会按会话升级状态文件。降级时需恢复配套备份。详见[版本变更与回退步骤](CHANGELOG.md)。

## 从私聊开始

需要 Node.js ≥ 20.3、Koishi `^4.18.0` 和同机运行的 LM Studio API 服务。先在 LM Studio 中启动服务，然后在 Koishi 实例目录安装插件。

```sh
npm install koishi-plugin-lmstudio@^0.1.4
```

若使用本地候选包或 [GitHub Releases](https://github.com/Mlnikko/Koishi-LMStudio/releases) 附件，可将安装包放入实例目录，改用 `npm install ./koishi-plugin-lmstudio-0.1.4.tgz`。

在 Koishi 控制台配置插件，或将示例合并到现有配置。启用前把 `qq` 和示例 ID 换成适配器实际提供的平台名和账号 ID。

```yaml
plugins:
  lmstudio:
    baseUrl: http://127.0.0.1:1234/v1
    allowedUids: ['qq:123456789']
    groupChat: false
```

1. 私聊发送 `/lm.models` 检查连接。插件会过滤识别出的嵌入模型。开启[按需加载](https://lmstudio.ai/docs/developer/openai-compat/models)后，列表可能包含尚未加载的模型。
2. 只有一个聊天候选时可直接发送 `/lm 你好`。有多个时先发送 `/lm.model 模型编号`，或配置默认 `model`。
3. 发送图片时请选择视觉模型。插件还会访问同一服务的 `/api/v1/models` 检查视觉能力。

### 谁可以使用命令

- 推荐只配置 `allowedUids` 来限定平台。账号本身含冒号时保留完整 ID，如 `qq:a:b` 匹配 qq 平台的 `a:b`。
- `allowedUsers` 对所有平台按原始 ID 匹配。两份名单取并集。**两份都为空或 `allowedUsers` 含 `'*'` 时，所有账号都可使用私聊命令。** 0.1.3 及更早版本不识别 `allowedUids`，切勿将本例直接用于旧版。
- 群聊还需启用 `groupChat` 并显式 @ 机器人，仅叫昵称不会触发。插件忽略自身和标记为机器人的消息。
- 给其他插件提供服务时可关闭 `enableCommands`。上述限制只约束本插件的命令，调用服务的插件要自行检查授权。

## 命令

默认可用 `/lm` 或 `lm`。开启 Koishi 严格前缀模式时遵循宿主设置。若任一命令名或别名已被占用，插件会记录警告并只提供服务。

| 命令 | 行为 |
| --- | --- |
| `/lm <消息>` | 继续对话，可附图或引用消息。`-h`、`--help`、`$(...)` 和尖括号文本会传给模型 |
| `/lm.stop` | 中止当前聊天或图片下载，只回复一次。取消或超时后不会自动重发 |
| `/lm.new` | 删除当前地址、当前模型的话题历史与图片，保留模型、预设和技能选择。无法自动确定模型时先选模 |
| `/lm.models` | 列出聊天候选 |
| `/lm.model [编号]` | 查看或切换模型，切回原模型可继续之前的话题 |
| `/lm.preset [名称]` | 查看或切换预设，`off` 关闭 |
| `/lm.skill [名称]` | 查看或切换本地技能，`off` 关闭 |

只有聊天命令读取引用内容。插件按平台、机器人、用户和频道区分会话。同一会话一次只处理一条聊天或状态修改，期间仍可中止和查询。每个服务地址分别保存选择，每个模型有独立话题。

## 数据和网络访问

- 模型接口仅接受 `127.0.0.1`、`localhost` 或 `[::1]` 的 HTTP 回环地址，路径为 `/v1`。聊天响应体上限 1 MiB，模型列表 4 MiB，显示回复最多 65,536 个字符。
- 消息或引用中的远程图片会从来源站点下载。插件会检查解析结果和重定向目标，拒绝本机及内网地址，并检查文件头与大小。支持 PNG、JPEG、GIF 和 WebP。
- `dataDir/sessions` 保存选择与话题，`dataDir/history` 保存对话和图片。超出上下文预算时按整轮裁剪，闲置会话不会自动过期。请限制数据目录和备份的访问权限。
- 本地预设放在 `dataDir/presets/<名称>.md`，使用 UTF-8，最多 8000 字。配置 `presetsDir` 后可通过 `lmstudio/<名称>` 选择桌面端 `*.preset.json` 中的提示词和采样参数。
- 技能默认放在 `dataDir/skills/<名称>/SKILL.md`。YAML 文件头需有 `name` 和 `description`，`name` 与目录名一致，使用小写字母、数字和连字符。正文只作为提示词，不会执行脚本或调用本机工具。

## 配置参考

目录支持 `~/`，相对路径以 Koishi 的 `ctx.baseDir` 为基准。

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:1234/v1` | 本机 API 地址 |
| `apiKey` | 空 | LM Studio 启用 Bearer 认证时填写 |
| `model` | 空 | 默认模型编号，空值表示自动选模 |
| `enableCommands` | `true` | 注册命令 |
| `allowedUids` | `[]` | 指定平台的账号数组，格式为 `平台:完整账号ID` |
| `allowedUsers` | `[]` | 跨平台的原始账号 ID 数组 |
| `groupChat` | `false` | 允许在群聊中 @ 机器人使用命令 |
| `dataDir` | `data/lmstudio-plugin` | 插件数据目录 |
| `presetsDir` | 空 | 可选的 LM Studio 桌面预设目录 |
| `defaultPreset` | 空 | 聊天命令的默认预设 |
| `skillsDir` | 空 | 覆盖默认技能目录 |

预算与超时均为整数。插件、子客户端和独立客户端共用以下范围。

| 配置 | 默认值 | 范围 | 含义 |
| --- | ---: | --- | --- |
| `maxTokens` | 2048 | 1–32768 | 单次生成 token 上限，与预设取较小值 |
| `historyTurns` | 20 | 1–100 | 保留的历史轮数 |
| `historyChars` | 12000 | 1500–256000 | 系统提示、历史和当前输入的字符预算 |
| `historyImages` | 4 | 1–100 | 上下文图片数量 |
| `historyImageBytes` | 20971520 | 1–2147483647 | 上下文图片总字节数，默认 20 MiB |
| `maxImageBytes` | 10485760 | 1–2147483647 | 单图字节数，默认 10 MiB |
| `timeoutMs` | 300000 | 1000–2147483647 | 生成超时毫秒数，单次 `chat` 可覆盖为 1–2147483647 |

## 在其他插件中使用

用 `inject` 声明运行时依赖。TypeScript 项目还需引入本包的[类型声明](index.d.ts)。示例主动读取命令默认预设，省略 `conversation` 进行无状态调用。

```ts
import type { Context } from 'koishi'
import type {} from 'koishi-plugin-lmstudio'

export const inject = ['lmstudio']

export async function ask(ctx: Context, input: string, signal?: AbortSignal) {
  const service = ctx.lmstudio
  const name = service.config.defaultPreset
  const preset = name ? service.presets.read(name) : undefined
  const reply = await service.chat({ input, preset, signal })
  return { content: reply.rawText ?? reply.text, truncated: reply.truncated }
}
```

- `models(signal?)` 列出聊天候选，`resolveModel(selected?, signal?)` 校验或选择模型。`config` 为只读配置，不含 `apiKey`。`presets` 支持 `list`、`read`、`listDesktop`、`readDesktop`。
- `chat` 接受字符串或有序图文片段，如 `[{ type: 'text', text: '图里是什么？' }, { type: 'image', bytes: pngBuffer }]`。图片需传 `Buffer`。回复包含 `model`、`text`、`truncated`。截断时 `text` 附带提示，`rawText` 保留原文。解析结构化结果前请检查 `truncated`。
- 持久化时传入稳定的 `conversation`，建议用 `[插件名, 平台, 机器人ID, 用户ID, 频道ID, 话题]` 这样的字符串数组。避免缺失值和非有限数字。相同目录、地址、模型和会话键会共享历史。传入相同 `id` 可重放仍保留的已提交轮次。
- **只清一个模型时请调用 `clearHistory(conversation, model)`。** 省略模型会使用客户端默认模型。若客户端自动选模，则清除该地址下此会话能识别的全部模型历史和图片。记录损坏时请显式指定模型。同一进程中清理前的请求仍可能返回，但不会读取新历史或写回旧记录。
- `ctx.lmstudio.createClient(options?)` 继承插件配置，切换服务地址时不会自动沿用密钥。插件卸载时会取消服务和子客户端的在途请求。包入口导出的 `createClient(options?)` 由调用方管理，持久化需指定 `root`。

## 参与开发

在仓库根目录运行 `npm ci --ignore-scripts`、`npm test` 和 `npm pack --dry-run --ignore-scripts`。测试使用临时目录和模拟模型。参阅[维护指南](https://github.com/Mlnikko/Koishi-LMStudio/blob/main/AGENTS.md)和[开发计划](https://github.com/Mlnikko/Koishi-LMStudio/blob/main/ROADMAP.md)。
