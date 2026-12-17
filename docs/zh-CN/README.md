# praxis-feishu

一个飞书或 Lark 私聊，对着一个 Praxis Daemon。本进程保持飞书长连接，用 JSON-RPC 2.0 和 Daemon 说话。它不轮询，不在本地排队，也不自己判断回合何时结束。

需要 Node.js 22 或更高版本。许可证是 [MIT](../../LICENSE)。英文说明在仓库根目录的 [README.md](../../README.md)。

## 安装

当前发布：

```bash
npm install -g https://github.com/nerdneilsfield/praxis-feishu/releases/latest/download/praxis-feishu.tgz
```

指定版本时，标签和文件名用同一个版本号：

```bash
npm install -g https://github.com/nerdneilsfield/praxis-feishu/releases/download/v<版本>/praxis-feishu-<版本>.tgz
```

需要 Praxis 0.4。本 bridge 用到 `workspace/list`、消息里的 `images`、详细的 `daemon/status`、`models/list` 和 `control/apply`，0.4 的 Daemon 都提供。状态文件是版本 5，与 0.3.1 及更早版本的格式不兼容。从这些版本升级时先删掉旧的状态文件（默认 `~/.praxis-feishu/state.json`），旧文件会被拒绝，不会迁移。

## Daemon 配置

`[[bridge]]` 和 `[[remote]]` 只从 Daemon 自己的配置读取：`--config`、`PRAXIS_CONFIG`，或默认路径。Daemon 启动时读一次。改完要重启。

```toml
[[bridge]]
name = "feishu"
command = "praxis-feishu"
args = ["--env-file", "<环境文件路径>"]

[[remote]]
channel = "feishu"
user = "<owner 的 open_id>"
allow = ["read", "message", "control", "decide"]
```

`command` 要在 Daemon 的 `PATH` 里，或者写成绝对路径。Daemon 随自己启动这个进程，停止时发 SIGTERM，日志写在 `state/bridge-feishu.log`。进程退出后不会自动再拉起。也可以自己运行 `praxis-feishu`，聊天行为相同。

本进程发出的 `origin.channel` 固定是 `feishu`，所以 `channel` 写 `feishu`。`user` 与 `PRAXIS_FEISHU_OWNER_OPEN_ID` 是同一个 open_id。bot 可用本机所有已信任的项目，用 `/workspace` 切换；在对应项目目录执行 `praxis trust allow`。带 `origin` 的请求不能修改信任。

`allow` 决定这个来源能调用什么：

| 权限 | 本 bridge 用它做的事 |
| --- | --- |
| `read` | `events/watch`、`session/subscribe`、`workspace/list`、`daemon/status`、`session/show`、`models/list` |
| `message` | 普通消息回合、`inbox/queue`、`inbox/steer`、`inbox/redirect`、`turn/cancel` |
| `control` | `/refine`（`turn/start` 的非消息回合）、`/model`、`/mode`、`/effort`（`control/apply`） |
| `decide` | `decision/answer` |

## 环境变量

必填：

| 变量 | 含义 |
| --- | --- |
| `PRAXIS_FEISHU_APP_ID` | 飞书或 Lark 应用的 App ID |
| `PRAXIS_FEISHU_APP_SECRET` | App Secret |
| `PRAXIS_FEISHU_OWNER_OPEN_ID` | 唯一会得到回复的 `ou_…` open_id |

连接变量都是可选的。设置了 `PRAXIS_FEISHU_REMOTE` 时用它，socket 变量被忽略。三个都不设时，连 Praxis 的默认 socket `~/.local/state/praxis/daemon.sock`。

| 变量 | 连接 |
| --- | --- |
| `PRAXIS_FEISHU_STATE_DIR` | Unix socket，路径是 `<目录>/daemon.sock`。NDJSON，每行一条 JSON-RPC。第一条调用是 `initialize`。 |
| `PRAXIS_FEISHU_SOCKET` | socket 路径，覆盖 `PRAXIS_FEISHU_STATE_DIR`。协议相同。 |
| `PRAXIS_FEISHU_REMOTE` | `ssh -T -- <主机>` 先加载用户环境文件（`~/.profile`、`~/.local/bin/env`、`~/.cargo/env`），再经远端登录 shell 执行 `praxis daemon proxy`（bash/zsh 在需要时回退交互 shell）。子进程的标准输入和标准输出就是同一份 NDJSON。 |

可选：`PRAXIS_FEISHU_DOMAIN`（`lark`，或完整 URL；不设置则连接飞书）、`PRAXIS_FEISHU_STATE_FILE`（默认 `~/.praxis-feishu/state.json`）。模型用 Daemon 自己的配置。本进程不发送 `base_url` 或 `config`。

`praxis-feishu --help` 会打印这份清单。`--env-file <路径>` 在启动前读入 `KEY=value` 行。

飞书应用需要机器人能力，并用长连接接收事件。连接由本进程主动建立，机器不需要公网地址。它只接受 `PRAXIS_FEISHU_OWNER_OPEN_ID` 的私聊。

## 聊天

空闲时，普通文字或图片开始一个回合；已有回合时调用 `inbox/queue`。图片消息或带图的富文本消息会从飞书下载图片资源，随消息以 `images` 发送；没有其他文字的纯图片消息会附带 `请看这张图片。`，因为 Praxis 拒绝空消息。

未绑定工作区的聊天收到普通文字时：只有一个已信任工作区会直接绑定并继续；有多个时回复选择卡并提示“选好后再发一次”（该消息不发给 Daemon）；没有时提示先在电脑上运行 `praxis trust allow`。

| 命令 | 作用 |
| --- | --- |
| `/workspace` | 发出已信任工作区的选择卡，点击后切换当前聊天绑定的工作区并清空会话。 |
| `/model [文字]` | 用 `models/list` 的结果发一张模型卡，每页 10 个，“上一页/下一页”在同一张卡上翻页，首次打开时停在当前模型所在的页；点一个模型调用 `control/apply` 的 `set_model`。`/model <id>` 在文字恰好等于某个模型的 key 或 id 时直接切换，否则按 key 或 id 的子串（不区分大小写）筛选后显示卡片。 |
| `/mode [build\|plan]` | 不带参数时用 `session/show` 显示当前模式，并给每个取值一个按钮；带参数直接设置。 |
| `/effort [none\|minimal\|low\|medium\|high\|xhigh\|max]` | 同 `/mode`，用于推理 effort。 |
| `/status` | 带 bridge 的 `origin` 调用 `daemon/status`，回复一张卡片：进程启动时间、活跃时长、内存、CPU、计数、活跃会话、各窗口用量表，以及会话的模型、模式和 effort。 |
| `/steer <文字>` | 调用 `inbox/steer`；Daemon 把消息留下而不开始回合时，这里也不开始。 |
| `/redirect <文字>` | 调用 `inbox/redirect`；这个聊天没有进行中的回合时在本地被拒绝。 |
| `/cancel` | 调用 `turn/cancel`。 |
| `/refine` | 让 Daemon 整理项目记忆，写入前先发确认卡。 |
| `/help` | 列出这些命令。 |

`/model`、`/mode`、`/effort` 都需要已有会话和 `control` 权限，Daemon 的错误（如 `denied`）原样回复为文字。

`client_msg_id` 是飞书的 `message_id`。`origin` 是 `{"channel":"feishu","user":"<owner open_id>"}`。写入确认先到的回答生效。之后再点，卡片改成已经有人回答。

回复卡在文字到来时最多每秒更新一次，回合结束时再立即更新一次，并另发一条完成文字。卡片回调在 3 秒内返回；更慢的工作随后再更新卡片。

进行中的回复卡有“刷新”、“改为手动刷新”/“改为实时刷新”和“取消”三个按钮。手动刷新时，卡只在回合开始、点“刷新”或切换模式、回合结束时更新；期间收到的文字先留着，下次刷新时一并显示。这个模式对所有回复卡和之后的回合生效，并保存在状态文件里。在已结束的回合的卡上点“刷新”，会提示卡上已经是最终内容。

状态文件是版本 5，保存 watch 游标、`chat_id` 到 `{ workspace, session_id }` 的对应和回复卡的刷新模式。更旧的文件会被拒绝，不迁移。

## 开发

`server/rpc-types.ts` 由 Daemon 的 JSON Schema 生成。升级 Praxis 后，用新的二进制重新生成：

```bash
PRAXIS=/path/to/praxis npm run generate:types
```

脚本执行 `praxis daemon schema`（未设置 `PRAXIS` 时用 `PATH` 上的 `praxis`）。不要手改生成的文件。
