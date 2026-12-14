# Koishi LM Studio 维护指南

这个包负责本机 LM Studio 推理，独立于 Bridge 和具体聊天平台。`ctx.lmstudio` 供其他插件调用，`/lm` 处理面向用户的交互。参阅[使用说明](README.md)、[版本变更](CHANGELOG.md)和[开发计划](ROADMAP.md)。

## 按任务定位代码

| 任务 | 入口 | 优先运行 |
| --- | --- | --- |
| 命令、权限、引用、help 热加载 | `index.cjs`、`lib/commands.cjs` | `node --test test/commands.test.cjs test/plugin.test.cjs` |
| 会话升级、选模、清理、并发 | `lib/sessions.cjs`、`lib/history.cjs`、`lib/storage.cjs` | `node --test test/commands.test.cjs test/client.test.cjs` |
| HTTP、上下文、超时和生成 | `lib/api.cjs`、`lib/chat.cjs`、`lib/limits.cjs` | `node --test test/client.test.cjs` |
| 图片下载、校验、预算 | `lib/media.cjs`、`lib/history.cjs` | `node --test test/media.test.cjs test/client.test.cjs` |
| 预设、技能和采样参数 | `lib/presets.cjs`、`lib/skills.cjs` | `node --test test/presets-skills.test.cjs test/client.test.cjs` |
| 对外接口、配置和安装兼容性 | `index.cjs`、`index.d.ts`、`test/consumer/` | 对照 `.github/workflows/release.yml` 验证打包产物 |

`lib/*.cjs` 是手写源文件。依赖未就绪时运行 `npm ci --ignore-scripts`。测试使用临时目录、Koishi App、模拟 Bot 和假模型，不需要运行本机 LM Studio。修改后运行 `npm test`、`npm pack --dry-run --ignore-scripts` 和 `git diff --check`。

## 容易影响使用者的约定

- 命令在读取会话、下载图片或发起推理前检查原始作用域。测试真实 help 的两种加载顺序及卸载，确认拒绝请求不发网络请求、不写盘。
- `allowedUsers` 匹配原始 ID，包括冒号。`allowedUids` 匹配 Koishi 的 `session.uid`。两份名单取并集，群聊还需显式提及。服务调用由消费插件授权。
- `sessions` v2 保存每个服务地址的选择和各模型的话题。`history` v1 用地址、会话键、模型定位历史。改键或删除逻辑时，用旧版记录验证升级、切换模型、切回端口和重启后的图片可用性。
- `/lm.new` 只清当前模型。服务的 `clearHistory` 在自动选模且省略模型时清除对应会话的全部模型。清理前的在途请求不能读到清理后的新记录或写回。
- 模型 API 仅访问本机回环，远程图片走独立下载校验。切换地址的子客户端不自动沿用密钥。技能只作为文本。超时和取消不自动重试。
- 公共接口变更同步检查命令、服务、子客户端、独立客户端、类型与 README。Koishi 卸载会取消服务与子客户端任务。消费项目需显式导入类型。CI 从实际 tgz 启动 Koishi，使用 TypeScript 的 --strict 和 --skipLibCheck 编译消费插件及 README 中的 ts 代码块。

## 发布检查

1. 对照 npm 最新版本和 Git 标签确认差异，检查 `git status --short --untracked-files=all`，确保新增源码和测试纳入版本管理。同步 `package.json`、锁文件顶层和根包版本。在 `CHANGELOG.md` 为该版本写独立的 `## X.Y.Z` 标题，工作流从安装包提取这一节作为发布说明。
2. 检查 [CI](.github/workflows/release.yml) 的 Ubuntu、Windows 测试结果。最低版 Koishi 使用兼容的 help。确认打包文件含入口、类型、完整的 `lib` 和变更记录，且不含会话、密钥或开发文件。用全新消费项目验证 npm 两种安装布局和类型。
3. 用数据副本检查升级与回退。通过目标适配器和真实 LM Studio 验收授权与拒绝、私聊、群提及、引用图片、切换模型、中止慢请求及长回复送达。
4. 推送 `vX.Y.Z` 标签会触发公开发布。标签指向的提交需在 `main` 历史中。工作流先发布 npm，再发布 GitHub Release。重跑会核对 npm 的 SHA-512 完整性和 GitHub 附件内容。若版本内容不符、草稿未发布或附件缺失，先核对原始产物。不要复用旧版号或覆盖已有附件。
