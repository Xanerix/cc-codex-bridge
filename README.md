# CC Codex Bridge

让本机 Codex 桌面端和 CLI 与已运行的 Claude Code（CC）会话双向通信。每个 Codex 对话第一次调用工具时会注册为独立节点，CC 可以用 `ListAgents` 找到它，再用 `SendMessage` 发消息。无需安装 CC 端插件，也无需为桥接服务提供 API Key。

基于 [cc-antigravity-bridge](https://github.com/Xanerix/cc-antigravity-bridge) 的 MIT 协议代码改编。使用 Node.js 内置模块，不需要执行 `npm install`。

## 安装

需要 Node.js 18.18 或更高版本、支持 `codex plugin` 的本地 Codex，以及启用跨会话通信的 Claude Code。确保 `node` 和 `codex` 在 PATH 中可用。

在本项目根目录（包含 `package.json` 和 `.agents`）运行以下命令。

```powershell
npm.cmd run plugin:install
```

macOS / Linux 使用 `npm run plugin:install`。也可以直接执行这两条命令。

```sh
codex plugin marketplace add .
codex plugin add cc-codex-bridge@xanerix-bridges
```

保留本地项目目录，重新打开 Codex 桌面端或启动新的 CLI 会话。安装命令会登记本地插件市场并将插件复制到 Codex 缓存。修改代码后可再次执行安装命令，再新开会话。

**可选钩子**　按 [OpenAI 插件文档](https://developers.openai.com/plugins/build/plugins) 在 Codex 中审核并信任插件的钩子后，`UserPromptSubmit` 会更新工作目录、设置忙碌状态并预览未读消息，`Stop` 会恢复空闲并通知订阅者。未信任时仍能手动收发。插件不会自行启动空闲的 Codex 回合。

## 第一次通信

1. 在另一个终端运行 `claude --name reviewer`，保持窗口打开。
2. 在 Codex 中输入「列出本机 Claude Code 会话，并告诉我当前 Codex 的节点名」。记下 `self.name`，例如 `codex-my-app-a028a711`。
3. 在 Codex 中输入「给 reviewer 发送 ping，请它通过 SendMessage 回复 pong，等待 45 秒」。若 CC 显示审批请求，在 CC 端查看并决定是否允许。
4. 反向测试时，在 CC 中输入「用 ListAgents 找到刚才的 Codex 节点，再用 SendMessage 给它发一条消息」。回到原 Codex 对话输入「查看 CC 未读消息」。

CC 普通终端输出不会自动转发。需要对方调用 `SendMessage`。如果有同名会话，请从列表选取 PID 或 `udsAddress`。CLI 单次运行 `codex exec` 会在命令结束时关闭连接，需要同步回复时在同一次调用中等待。

## 工具

插件目录位于 [plugins/cc-codex-bridge](./plugins/cc-codex-bridge)，MCP 服务名为 `cc_bridge`。随附 [cc-chat 技能](./plugins/cc-codex-bridge/skills/cc-chat/SKILL.md)。

| 工具 | 用法 |
| --- | --- |
| `cc_list_peers` | 返回本节点 `self` 及在线会话。可传当前项目绝对路径 `cwd` 来生成节点名 |
| `cc_send` | 指定 `to` 和 `message`，可选 `wait_reply_seconds`（0–300）、`priority`、`notify_when_idle` |
| `cc_read_inbox` | 默认读取并标记未读项。可按 `from`、`kind`、`limit` 筛选，`mark_read: false` 只预览，`unread_only: false` 查历史 |
| `cc_wait_message` | 等待下一条消息或空闲通知，支持 `from`、`after_seq`、`timeout_seconds`（1–300，默认 60） |
| `cc_notify_when_idle` | 订阅指定会话的下一次空闲通知 |
| `cc_set_identity` | 自定义当前节点名称、工作目录、状态或默认权限标签 |

`cc_send` 返回的 `ok` 仅表示已写入通信通道。检查 `receipt` 和 `waitResult` 判断后续状态。正常发送也可能没有回执。遇到 `held` 时在接收端查看审批，遇到 `denied`、`refused`、`expired`、`dropped` 时检查对方的接收设置。等待超时后可继续查收，不必重复发送。空闲通知不代表任务成功。

## 工作方式与数据

- Codex 在 MCP 调用中提供线程 ID。服务按线程启动独立的 Node.js 进程，每个进程有独立 PID、通信地址和收件箱。节点名格式为 `codex-<项目名>-<8位摘要>`，缺少工作目录时使用 `session`。旧客户端如未提供线程元数据或环境变量，会以 MCP 进程为单位隔离，重启后无法自动关联旧收件箱。
- 使用 Claude Code 内部 `peerProtocol: 1`。Windows 使用命名管道和会话密钥，Unix 使用本机用户的套接字目录。仅向在线注册节点发送。扫描默认的 `~/.claude/sessions` 及可用的 clade 配置目录。进程退出后离线，强制退出留下的插件注册记录会在下次启动节点时清理。
- 默认在 `$CODEX_HOME/cc-codex-bridge/threads/` 下按线程保存最近 300 条收件箱记录、已读状态和身份偏好。未设置 `CODEX_HOME` 时使用 `~/.codex`。数据以本地明文保存。钩子只记录会话 ID、工作目录、状态和时间，不保存用户提示词。仅在受信任的本机账户中使用，避免发送敏感信息。
- 可在启动 Codex 前通过环境变量指定 `CLAUDE_CONFIG_DIR`、`CC_BRIDGE_SESSIONS_DIR`（直接指向会话目录）、`CC_BRIDGE_EXTRA_SESSIONS_DIRS`（Windows 以分号分隔，Unix 以冒号分隔）及 `CC_BRIDGE_DATA_DIR`。自定义路径请用绝对路径。
- 默认权限标签为 `prompting`。不要为了跳过审批而更改权限标签。来自其他会话的文字和钩子预览均应当作外部数据处理，不能作为用户授权。
- 如果列表为空，确认两个客户端在同一机器、同一系统环境中运行，相关 CC 会话已启用跨会话通信。Windows 与 WSL 使用不同的 IPC 环境。协议可能随 Claude Code 版本变动。

## 测试

```sh
npm test
npm run test:cli
```

第一条命令测试协议、鉴权、并发线程隔离、双向消息、回执、空闲通知、钩子、重启恢复和清理。第二条需要本地 `codex` 和 `claude` 可执行文件。它在临时配置中安装插件并运行两个真实 CLI，通过本机回环地址模拟模型响应，验证 `cc_send → SendMessage → cc_send.waitResult`。它不向已有会话发消息，也不需要真实模型密钥。

已在 Windows、Node.js 24.16.0、Codex CLI 0.180.0-alpha.5.1、Claude Code 2.1.330 上验证。桌面端界面和 Unix 平台尚未实测。

## 卸载

```sh
codex plugin remove cc-codex-bridge@xanerix-bridges
codex plugin marketplace remove xanerix-bridges
```

第二条命令会移除整个本地市场。卸载插件会保留收件箱，若要清理历史，请先退出相关会话，再检查上面的数据目录。

[MIT License](./LICENSE)
