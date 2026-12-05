# dsh-next-session-kit

[English](README.md) · [中文](README.zh.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

在 DeepSeek Harness（`dsh`）Web GUI 中**永久删除已归档的会话**。

DSH 能归档会话，却不能删除会话。本插件在**已归档的会话行**上增加「删除会话」按钮。确认对话框后，它会删除该会话在本地的日志目录和投影缓存，该行随即从列表消失。

## 功能

- 只在**已归档**的会话行上显示删除按钮，位于归档按钮之后。
- 弹出二次确认对话框，明确提示删除不可撤销。
- 正在运行的会话拒绝删除（HTTP 409），请先停止。
- 只删除该会话自己的数据：
  - `<DSH_HOME>/sessions/<项目>/<会话>/`（会话日志）
  - `<DSH_HOME>/storages/session_projcache/sessions/<会话>.json`（投影缓存）
- 不触碰共享数据：附件、请求图片缓存、文件上传索引。
- 幂等：对已不存在的会话再次删除会返回 `not_found`，不会报错。

## 未包含（v0.1.0）

以下功能曾被提出，但**尚未实现**，因为当前 DSH 核心没有向插件提供所需机制：

- **删除会话中的某一条消息或某一轮对话。** 模型上下文由只追加的会话日志推导，对话界面也从日志渲染。插件无法从日志中移除较早的一轮，也无法在界面中隐藏它。
- **把已发送的消息编辑为同一会话中的新分支。** 现有机制只能通过 fork 创建新会话，无法在原会话内分支。
- **原地编辑 AI 回复。** 投影可以改变模型看到的内容，但对话界面仍显示原文，编辑结果无法一致展示。
- **连同数据把会话移动到其他工作区。** 会话的存储路径和工作区归属由其工作目录决定，没有 API 能修改它。

这些功能需要 DSH 核心改动，作为后续工作跟踪，不在本版本承诺范围内。

## 运行要求

- DeepSeek Harness，并带有 Cordis 插件宿主（`@deepseek-ai/cordis` ^4.0.1）。
- Node.js `^22.19.0 || >=24.0.0`。

## 安装

从 GitHub 安装到某个 profile：

```sh
dsh plugin --profile <你的-profile> add github:newreport/dsh-next-session-kit
```

然后重启 DSH，已归档会话行上会出现删除按钮。

## 与 dsh-session-delete 共存

[`@mcf171/dsh-session-delete`](https://github.com/mcf171/dsh-session-delete) 在每个会话行菜单中增加删除项。本插件只在已归档行上增加删除按钮。两者可以同时安装；如果只想保留一个入口，请二选一。

## 安全

删除是永久的。删除后本插件无法恢复该会话。如需保留副本，请先备份 `<DSH_HOME>/sessions`。

## 开发

```sh
node --test
node --check lib/purge.js
node --check lib/index.js
node --check lib/client.js
```

清理逻辑是纯函数，由 `test/purge.test.mjs` 覆盖。本版本的浏览器端尚未在真实 GUI 中验证，详见 CHANGELOG。

## 许可证

MIT，见 [LICENSE](LICENSE)。
