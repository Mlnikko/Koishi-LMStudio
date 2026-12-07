# Koishi LM Studio

在 Koishi 中通过本机 LM Studio 做连续对话和图片问答。单独安装即可使用，无需浏览器扩展或 ChatGPT 账号。需要 Node.js 20.3+、Koishi 4.18 和本机已启动的 LM Studio API 服务。

## 独立安装

从本仓库 GitHub Actions 的 `lmstudio-package` 构建产物或对应版本的 GitHub Release 取得安装包，在 Koishi 实例目录运行 `npm install ./koishi-plugin-lmstudio-0.1.0.tgz`。启用插件后，把自己的账号 ID 加入 `allowedUsers`。空白名单只提供 Koishi 服务，填 `*` 允许所有账号。

```yaml
plugins:
  lmstudio:
    baseUrl: http://127.0.0.1:1234/v1
    allowedUsers:
      - '你的账号 ID'
    groupChat: false
```

| 命令 | 功能 |
| --- | --- |
| `/lm.models` | 列出可用的聊天模型 |
| `/lm.model 模型编号` | 为当前对话选择模型。只有一个模型时可直接开始聊天 |
| `/lm 你好` | 开始或继续对话，可附图或引用原消息；图片需要支持视觉的模型 |
| `/lm.new` | 使用新的会话历史，保留已选模型、技能和预设 |
| `/lm.preset`、`/lm.preset 名称` | 列表或选择预设。`off` 关闭 |
| `/lm.skill`、`/lm.skill 名称` | 列表或选择本地技能文本。`off` 关闭 |

独立会话按平台、机器人、用户、频道、话题和模型隔离。重启后可继续。群聊需开启 `groupChat`，并由白名单用户 @ 机器人。配置 `apiKey` 可使用启用了认证的本机服务。

数据默认在实例的 `data/lmstudio-plugin`。把 Markdown 提示词放进其中的 `presets/名称.md`，技能放在 `skills/名称/SKILL.md`。技能使用带 `name` 和 `description` 的 YAML 文件头，正文作为模型指令。设置 `presetsDir` 可读取 LM Studio 桌面保存的 `*.preset.json`，在列表中以 `lmstudio/名称` 显示。

## 与 ChatGPT Bridge 一起使用

在支持此拆分的 Bridge 版本中，同时启用两个插件即可继续使用 `/mode 本地`、`/admin model`、`/preset`、`/skill` 以及原有群友模式。通过 Bridge 发起的任务沿用 Bridge 的权限、队列、配置和数据目录。使用相同服务地址和模型时，旧的对话历史及图片可直接读取。独立命令使用自己的白名单和会话。

从旧版本升级时可先启用本插件，仅在需要独立命令时填写白名单。已有 Bridge 连接设置可沿用。显式配置本插件的 `baseUrl`、`apiKey` 或 `presetsDir` 时，对集成客户端也生效。更换服务地址后请在本插件重新填写对应令牌。

## 开发和发布

运行 `npm ci`、`npm test`。推送到 main 或提交 PR 时，GitHub Actions 会测试、打包并在独立 Koishi 实例验收安装。打与 package.json 版本匹配的 `vX.Y.Z` 标签后，工作流将同一份安装包挂到 GitHub Release。

若要同时发布到 npm，在仓库 Actions 变量中设置 `PUBLISH_TO_NPM=true`，在 Actions Secrets 中设置具有该包发布权限的 `NPM_TOKEN`。发布前请确认包名及版本的归属。
