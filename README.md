# lark-bot（飞书机器人）

## 简介

把飞书（中国区）群机器人接入 Paseo：在群里 @ 机器人或在单聊中直接发消息，内容会交给绑定到该会话的 Paseo provider 处理，回答以话题回复的形式挂回原消息。插件的运行时 ID 是 `lark-bot-sessions`，目录名为 `paseo-lark-bot`，manifest 中的名称是 `lark-bot`。

事件通过 lark-cli 的长连接订阅，本机只要能运行 lark-cli 并访问 `open.feishu.cn` 即可，不需要公网回调地址。

## 功能特性

- **会话绑定**：每个飞书群或单聊可独立绑定 provider、模型、思考深度、权限模式、工作目录和系统提示。
- **话题隔离**：群聊中每个话题对应一个独立的智能体会话，单聊使用一个持续会话；回复默认进入被 @ 消息的话题。
- **回复形式**：支持 `markdown`、纯文本和富文本 `post`（保留 `<at>`，可接力其他机器人）；长回复按代码块安全分段，可选模型/耗时页脚。
- **回执与进度**：表情回执（处理中 → 完成）或文字确认；处理中可原地更新进度卡片。
- **交互卡片**：dsh 的 `ask_user_question` 会以卡片发到话题，点选或提交后回写为权限答案（需订阅 `card.action.trigger`）。
- **附件**：接收图片、文件、语音和视频；智能体可通过插件提供的 `lark-bot-send` helper 将生成的文件回传到话题。
- **聊天内命令**：`/status`、`/new`、`/reset`、`/model`、`/mode`、`/thinking`、`/stop`、`/cron`、`/doctor`、`/whoami`、`/help` 等。
- **定时任务**：按 cron 表达式定时以新会话执行提示词，结果发回绑定会话。
- **问题跟踪**（可选）：把话题群的新话题登记到飞书多维表格，支持 AI 分类、状态流转和表情验收。
- **其他**：成员/机器人白名单、按发送者限流、AI 生成会话标题、回复改写、`/agents` 与 `/delegate` 跨 Agent 委派。

## 安装

前置条件：Paseo >= 0.17.0，已安装可用的 lark-cli。

1. 在 Paseo 的 Settings > Plugins 中开启插件功能。安装时 Paseo 会提示插件代码没有沙箱并需要信任，确认来源可信后再继续。
2. 本地目录安装：

   ```bash
   paseo plugin add <本地插件目录>
   ```

3. Git 源安装（可用 `--ref` 指定分支或提交）：

   ```bash
   paseo plugin add git:JunzhouChen-hct/paseo-lark-bot
   ```

该插件没有 `build` 步骤，安装时无需在插件目录执行 `npm install`，源码由 Paseo 直接加载。安装后运行 `paseo plugin ls`，确认 `lark-bot-sessions` 处于 running。

飞书侧还需要：把应用的事件订阅方式设为长连接，订阅 `im.message.receive_v1`；使用问题卡片/按钮时还需 `card.action.trigger` 回调；并授予收发消息、读取群成员等权限。

## 配置

在 Paseo 侧边栏的 **lark-bot** 页面（或命令面板搜索「打开 lark-bot」）中配置，保存后生效。

**应用凭证**（三选一）：

- 沿用 lark-cli 当前应用：不填插件内凭证，直接使用 lark-cli 钥匙串中的配置。
- 手动填写 App ID / App Secret：保存时先请求 `tenant_access_token` 接口校验；失败不会覆盖现有配置。成功后以非交互方式写入 lark-cli，并重启事件总线。
- 扫码创建新应用：运行 `lark-cli config init --new --brand feishu`，在页面内显示二维码；成功后自动改用新应用。

按本地使用场景，凭证以明文保存在 Paseo 设置中，请确保本机账户和备份安全，不要把真实密钥写进仓库或截图。

**会话绑定**：机器人启用后会监听消息，即使绑定列表为空。等「消息监听」显示「监听中」，先在飞书私聊机器人发一条消息，再刷新 `lark-bot` 页面。在「会话绑定」中点「添加会话」，选择群聊或刚出现的单聊，设置 provider、模型（留空用默认）、权限、工作目录等后保存。关闭 `enabled` 会停止监听并保留配置。「解绑当前机器人」会停止监听并清空插件内保存的凭证，可用 lark-cli 当前应用重新启用。`larkCliPath` 留空时自动查找 lark-cli。

## 使用

1. 在 Paseo 的 lark-bot 页面添加会话绑定并保存。
2. 把机器人拉进飞书群；在群里 @ 机器人并发送内容，或在单聊中直接发消息。
3. 结果会回复到被 @ 消息的话题。未绑定的会话默认不响应，可在全局设置中开启未匹配提示。

常用命令（群里 @ 机器人后发送，单聊直接发送）：

| 命令 | 作用 |
| --- | --- |
| `/help` | 命令列表 |
| `/whoami` | 查看自己的 open_id（用于白名单） |
| `/status` | 当前会话、模型、权限、排队和限额 |
| `/new` / `/reset` | 重开会话 / 清空话题覆盖并重建 |
| `/model` / `/mode` / `/thinking` | 查看或切换模型、权限模式、思考深度 |
| `/stop` | 清空本话题的排队消息 |
| `/cron list\|add\|remove\|on\|off\|run` | 管理定时任务 |
| `/agents` / `/delegate` | 查看并委派给其他 Paseo Agent（需在绑定中开启） |
| `/issues` / `/issue ...` | 查看和更新问题跟踪记录 |
| `/doctor` | 自检 lark-cli、事件监听、卡片回调和 provider |

命令不进入智能体，也不占用排队和限流额度。只有绑定白名单内的成员可以触发；白名单为空表示所有人可用。

## 开发

```bash
npm install
npm run typecheck
```

`npm install` 只用于开发时的类型检查和编辑支持，运行时不需要。修改源码后执行 `paseo plugin reload lark-bot-sessions` 重新加载，用 `paseo plugin logs lark-bot-sessions` 查看日志。客户端入口 `index.client.tsx` 只提供 lark-bot 管理页面，机器人逻辑在 `index.server.ts`、`server/` 和 `shared/` 中。