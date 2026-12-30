<p align="center">
  <img src="../assets/praxis-feishu-banner.jpg" alt="praxis-feishu — Multi-channel Bridge for Praxis · Feishu & Telegram" width="100%" />
</p>

# praxis-feishu

多通道 Praxis Daemon 桥接客户端（包含飞书 `praxis-feishu` 与 Telegram `praxis-telegram`）。支持在飞书 / Lark 私聊或 Telegram 私聊（及可选超级群 Forum Topics 分话题会话模式）中操作同一个 Praxis Daemon。进程通过 JSON-RPC 2.0 与 Daemon 通信，不轮询、不在本地排队，也不自行判断回合结束。

独立 Bun AOT 二进制发布（运行无需 Node.js；开发构建需 Bun）。许可证是 [MIT](../../LICENSE)。英文说明在仓库根目录的 [README.md](../../README.md)。

## 安装

### 方式一：Homebrew（macOS & Linux，无需安装 Node.js）

```bash
brew tap nerdneilsfield/apps
brew install --cask nerdneilsfield/apps/praxis-bridge
```

一次性安装 `praxis-bridge`、`praxis-feishu` 与 `praxis-telegram`。

### 方式二：从 GitHub Releases 直接下载归档包

从 [GitHub Releases](https://github.com/nerdneilsfield/praxis-feishu/releases) 下载对应平台的 `praxis-bridge-<版本>-<平台>.tar.gz`（支持 `linux-x86_64`、`linux-aarch64`、`macos-aarch64`）与 `SHA256SUMS`，校验校验和后解压 `praxis-bridge` 单文件二进制以及 `praxis-feishu` / `praxis-telegram` 包装脚本：

```bash
sha256sum -c SHA256SUMS --ignore-missing   # macOS 也可用: shasum -a 256 -c SHA256SUMS --ignore-missing
tar -xzf praxis-bridge-<版本>-<平台>.tar.gz --strip-components=1 -C "$HOME/.local/bin" \
  "praxis-bridge-<版本>/praxis-bridge" \
  "praxis-bridge-<版本>/praxis-feishu" \
  "praxis-bridge-<版本>/praxis-telegram"
```

## Daemon 协议与升级

此版飞书和 Telegram 客户端都要求 **Praxis RPC v2**。在运行 Daemon 的主机上执行 `praxis daemon schema`，检查顶层的 `protocol` 是否为 `2`。旧版 Bridge 0.7.7 只接受 v1。Praxis 的软件版本号与 RPC 版本号独立，单看软件版本无法判断两端是否匹配。

使用 `/overnight` 和 `interval=` 时，先把 Daemon 升级到 [Praxis 0.8.6](https://github.com/nerdneilsfield/praxis/releases/tag/v0.8.6)，再升级 Bridge。`/auto` 和 `/overnight` 都需要 `control` 权限。两次自动回合之间的等待计入总时长预算。

升级前先备份 Bridge 的状态文件。保留版本 5 的会话绑定和事件游标，无需重新绑定。0.3.1 及更早版本的状态文件不能直接加载，先将旧文件移到备份位置，再使用新路径启动。不要删除 Daemon 的会话数据库。

本机连接和 SSH 连接都在初始化时校验协议版本。若收到协议不匹配提示，请核对正在运行的 Daemon 和 Bridge 的实际路径。握手失败时客户端会关闭连接，不会降级。`events/watch` 和 `session/subscribe` 继续使用配置的渠道与用户身份。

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

使用 Telegram（`praxis-telegram`）时，将 `channel` 设为 `"telegram"`，并填写数字 Telegram user ID：

```toml
[[bridge]]
name = "telegram"
command = "praxis-telegram"
args = ["--env-file", "<Telegram 环境文件路径>"]

[[remote]]
channel = "telegram"
user = "<数字 Telegram user ID>"
allow = ["read", "message", "control", "decide"]
```

`command` 要在 Daemon 的 `PATH` 里，或者写成绝对路径。Praxis 0.4.5+ 会随 Daemon 启动这个进程，异常退出后按 2s–60s 指数退避自动拉起，停止时发 SIGTERM，日志以追加模式写在 `state/bridge-feishu.log`。也可以自己运行 `praxis-feishu`，聊天行为相同。

本进程发出的 `origin.channel` 固定是 `feishu`，所以 `channel` 写 `feishu`。`user` 与 `PRAXIS_FEISHU_OWNER_OPEN_ID` 是同一个 open_id。bot 可用本机所有已信任的项目，用 `/workspace` 切换；在对应项目目录执行 `praxis trust allow`。带 `origin` 的请求不能修改信任。

`allow` 决定这个来源能调用什么：

| 权限 | 本 bridge 用它做的事 |
| --- | --- |
| `read` | `events/watch`、`session/subscribe`、`workspace/list`、`workspace/diff`、`sessions/list`、`agents/profiles`、`daemon/status`、`session/show`、`session/history`、`session/historyPage`、`session/context`、`session/usage`、`session/pending`、`session/handoffRead`、`models/list`、`web/search`、`web/fetch`、`web/scrape`、`web/map`、`web/crawl`（按 `job_id` 查状态） |
| `message` | 普通消息回合、`session/create`、`session/fork`、`session/name`、`session/btw`、`session/handoff`（同时需要 `read`）、`inbox/queue`、`inbox/steer`、`inbox/redirect`、`inbox/dismiss`（`/drop`、`/queue clear`）、`turn/cancel`、`web/crawl`（按 `url` 启动） |
| `control` | `/agent <profile>`（ACP `session/create`）、`/advisor`（`control/apply`）、`/refine [global]`、`/compact`、`/revert`、`/model`、`/mode`、`/effort`、`/permissions`、`/goal`、`/auto`、`/overnight`、`/fold`、`/unfold`、`/reload` |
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
| `PRAXIS_FEISHU_REMOTE` | `ssh -T -- <主机>` 先加载 POSIX 环境文件（`~/.local/bin/env`、`~/.cargo/env`），再经远端登录 shell 执行 `praxis daemon proxy`（bash/zsh 在需要时回退交互 shell）。子进程的标准输入和标准输出就是同一份 NDJSON。 |

可选：`PRAXIS_FEISHU_DOMAIN`（`lark`，或完整 URL；不设置则连接飞书）、`PRAXIS_FEISHU_STATE_FILE`（默认 `~/.praxis-feishu/state.json`）。模型用 Daemon 自己的配置。本进程不发送 `base_url` 或 `config`。

`praxis-feishu --help` 会打印这份清单。`--env-file <路径>` 在启动前读入 `KEY=value` 行。

启用机器人，通过长连接订阅消息事件 `im.message.receive_v1` 和卡片交互回调 `card.action.trigger`，并发布应用配置。只订阅消息时，机器人能收消息，但收不到按钮点击。连接由本进程主动建立，机器不需要公网地址。它只接受 `PRAXIS_FEISHU_OWNER_OPEN_ID` 的私聊。

### Telegram（`praxis-telegram`）

`praxis-telegram` 基于 grammY 长轮询运行（内置 `@grammyjs/auto-retry`）。

必填环境变量：

| 变量 | 含义 |
| --- | --- |
| `PRAXIS_TELEGRAM_BOT_TOKEN` | `@BotFather` 颁发的 Bot Token |
| `PRAXIS_TELEGRAM_OWNER_ID` | 唯一允许交互的 Owner 数字 Telegram user ID（如 `123456789`） |

可选环境变量：

| 变量 | 含义 |
| --- | --- |
| `PRAXIS_TELEGRAM_TOPICS_CHAT_ID` | 数字超级群 ID（`-100…`），开启 Forum Topics 模式（`1 Topic = 1 Session`，仅限 Owner） |
| `PRAXIS_TELEGRAM_WEB_URL` | 手机能够访问的工作台地址。配置后菜单增加「打开 Web 工作台」，地址会显示给聊天参与者，请勿包含密钥或登录凭据。 |
| `PRAXIS_TELEGRAM_API_BASE` | 自定义 Telegram Bot API 根地址（默认 `https://api.telegram.org`） |
| `PRAXIS_TELEGRAM_PROXY` | HTTP(S) 或 SOCKS 代理地址（回退读取 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`） |
| `PRAXIS_TELEGRAM_STATE_DIR` / `PRAXIS_TELEGRAM_SOCKET` / `PRAXIS_TELEGRAM_REMOTE` | Daemon 连接方式，与 `PRAXIS_FEISHU_*` 相同 |
| `PRAXIS_TELEGRAM_STATE_FILE` | 状态文件路径（默认 `~/.praxis-telegram/state.json`） |

两种地址可以分别设置，启动参数优先于环境变量。Bot API 地址填根路径，支持反向代理的路径前缀，勿附加 `/bot<token>`、查询参数或片段。轮询、消息和文件下载共用该地址。如果 Telegram 拒绝工作台链接，Bridge 会保留其余菜单按钮。

```sh
praxis-bridge telegram --env-file ./telegram.env \
  --api-base https://proxy.example.org/tg \
  --web-url https://desk.example.org/
```

运行 `praxis-telegram --help` 可查看完整参数说明。

Telegram 原生体验特性：
- **移动端 HTML 排版与流式尾窗**：将 Markdown、表格（等宽 `<pre>`）和思考过程（原生可折叠 `<blockquote expandable>`）转为 Telegram HTML，运行中长输出自动跟随最新尾部窗口（~3300 字），并按标签闭合安全截断在 4096 字符内；实时刷新节流为 1.5 秒。
- **原生状态与快捷交互**：回合运行期间持续发送 `typing` 状态；启动时注册 `/` 命令菜单（`setMyCommands`）并自动剥离命令中的 `@bot` 后缀；支持尽最大努力的表情回应（`👀` 已接收、`⚡` 回复插话、`✅` 完成、`❌` 失败）。
- **原生回复（Reply-to-Message）交互**：用非 `/` 开头的消息回复运行卡时，即使已切换会话，`/steer` 也会发给原卡对应的回合。回复问题 / 表单决策卡可直接提交 `decision/answer`（单选题还会直接附带点选按钮）。
- **长回复自动附件**：当完成回复正文超过 3500 字时，自动附带发送 `reply-<turn>.md` 文档方便移动端阅读与复制。
- **Topics 分话题模式（`1 Topic = 1 Session`）**：配置 `PRAXIS_TELEGRAM_TOPICS_CHAT_ID` 后，群内每个 Topic（`chatId#threadId`）独立绑定各自的工作区与 Praxis 会话。

## 共享任务和知识管理

输入 `/help` 打开工作台，顶部显示当前会话、关注、待处理和草稿数量。未绑定时先选工作区或会话，绑定后可直接发消息。首页提供六个分区，各分区底部可展开命令说明。有审批时，待处理按钮直接显示在首页。

先在主机执行 `praxis daemon schema`，确认包含 `tasks/list`、`tasks/change` 和 `bot/templates`。只检查 RPC v2 无法区分旧版 Daemon。

- 发送 `/tasks` 新建任务和子任务，设置起止日期、负责人和交付记录。「我来认领」以机主身份认领。选择 Bot 或 Chat 后点「派发执行」才发送任务。看板和甘特图在 Web 的「统一待办 → 共享任务」。
- 点「任务与 Bot → 模板库」，可从 26 个模板中选择，包括工作日报和项目周报。预览首项任务后选择范围，填写职责，在「选择参考对话」中点选多个 Chat。执行方式直接点选，工作日和每周计划只需填写星期或时刻。主机按当地时间运行。高级规则可选「自定义规则」。
- 在「Bot 工作台」打开已有 Bot，查看草稿、职责、任务和计划。「工作动态」汇总交付、异常和即将执行的任务。转交结果只追加到目标草稿，保留当前绑定。
- 发送 `/history`，点「跨会话检索」，试用 `kind:output contains:timeout since:7d`。会话 ID 用逗号分隔，可同时指定项目、工作区或分组。点「查看原文」追踪关联事件。`/search` 继续搜索网页。
- 打开 `/help` 的「搜索与记忆 → 记忆库」，可检索、按 ID 读取、编辑、删除和回看来源。回合收尾建议只打开记忆预览或论坛草稿，提交后才写入。

Telegram 直接回复工作台表单，每行一项，最后一项可以有多行。用 `-` 或 `默认` 保留原值，`~` 清空可选项。只改第二项时可直接回复 `#2=新内容`。以 `/` 开头的文件路径可直接填写。重启后从菜单重新打开卡片，草稿保存在 Bridge 状态文件中。

`read` 可读主机共享任务和全局记忆。管理任务、Bot、计划和记忆需要 `control`，派发还需要 `message`。工作区和 Bot 目录沿用主机的信任设置。

## 从飞书或 Telegram 使用 Praxis Bots

Praxis Bot 在 Daemon 上保留长期职责和对话记录。飞书和 Telegram 机器人负责收发消息。两端使用同一套命令，每个聊天可绑定一个 Bot。

在 Daemon 主机上运行 `praxis bots`，输入 `w` 在当前已登记的工作区创建 Bot，或输入 `n` 创建全局 Bot。填好名称和长期职责后，单独输入一行 `.` 结束。在 Web 或 Desktop 的 **Bots** 中也可在创建时选择范围。升级前的 Bot 保持全局范围。

**工作区 Bot** 在选定目录中处理文件，只协调该目录的 Chat，沿用项目的信任设置。在飞书或 Telegram 中发送 `/workspace` 选择目录，再发送 `/bots`，即可看到当前工作区的 Bot 和已授权的全局 Bot。绑定工作区 Bot 时，`/new` 会在同一目录创建普通 Chat。撤销项目信任会同时影响项目下的普通 Chat 和工作区 Bot。

### 全局 Bot 共享工作区

同一主机的全局 Bot 共用 `<state_dir>/bots/shared` 下的文件，各自保留独立会话。`praxis trust all on` 对已登记和未来新增的项目生效，包括这个共享目录。`praxis trust all off` 关闭主机默认信任。单项决定优先。仅希望信任共享目录时，按以下步骤操作。

**先确认授权范围。** 信任设置适用于所有获准的远程渠道。全局 Bot 能查看同一 Daemon 上其他项目的会话历史并向其派活。只在这些渠道的用户都可以管理相关项目时授权。列出 Bot 需要 `read`，发送任务还需要 `message`，归档和恢复需要 `control`。

1. 在同一主机上运行 `praxis sessions --all --json`，按名称找到 Bot，确认 `bot_scope` 为 `global`。复制 `workspace` 的完整路径，同一主机新建的全局 Bot 会显示相同的路径。
2. 将下方示例替换为复制的路径，沿用 Daemon 的配置和状态目录。

   ```bash
   BOT_DIR='/absolute/path/to/state/bots/shared'
   praxis --workspace "$BOT_DIR" trust allow
   praxis --workspace "$BOT_DIR" trust status
   ```

3. 输出为 `trusted` 后，发送 `/bots` 并点 **切换到**。下一条消息会发给该 Bot。点 **关注** 可在切换到别的会话后继续收到进度。
4. 用 `/sessions` 返回普通会话。需要新建会话或启动外部 Agent 时，先用 `/workspace` 选择项目。全局 Bot 的共享目录不会出现在工作区选择卡里。

列表为空时，用 `/bots archived` 检查归档条目，并核对主机、目录信任状态和渠道的 `read` 权限。要撤销访问，在主机上运行 `praxis --workspace "$BOT_DIR" trust deny`。归档不会撤销信任。

## 聊天

### 飞书 Markdown 文件

在绑定会话的 owner 私聊里直接发送 `.md` 或 `.markdown`。文件须为非空 UTF-8 文本，最大 256 KiB。正文作为带文件名的资料发送，沿用忙时排队或已选行为。文件里的 `/cancel`、`!sh`、`!py` 不会作为 Bridge 命令执行。Bridge 不会把文件写进工作区。

长回复超过 6 段时，机器人发送前 5 段和完整的 `reply-*.md`。若附件失败，用 `/outline` 查看全文。在 `bridge-feishu.log` 里查 `feishu.file.failed`。`stage=upload` 时检查机器人上传资源权限 `im:resource` 和文件大小，`stage=send` 时检查机器人发消息权限与目标会话。接收附件失败查 `feishu.file.download.failed` 和获取消息资源权限。排障时只提供阶段、`apiCode`、`httpStatus` 和 `requestId`，不要粘贴正文或凭据。

发送 `/workspace`，选择工作区后就能看到会话。进入聊天后，点 **当前工作区会话** 返回原页，也可以在回复卡上点 **切换会话** 另开列表。浏览、刷新和关注都保留当前发送目标。点 **切换到** 后，下一条普通消息才会发往选中的会话。

普通会话和 Bot 按助手最后一条非空回复的时间倒序排列。尚无回复时取最近一条用户消息的时间，空会话排在最后。此排序需要 Daemon 在 `sessions/list` 中返回 `last_activity_at`。

空闲时，普通文字或图片开始一个回合；已有回合时调用 `inbox/queue`。图片消息或带图的富文本消息会从飞书下载图片资源，随消息以 `images` 发送；没有其他文字的纯图片消息会附带 `请看这张图片。`，因为 Praxis 拒绝空消息。

未绑定会话的聊天收到普通文字时：若已有普通会话则弹出选择卡；否则只有一个已信任工作区会直接绑定并继续，有多个时回复工作区选择卡并提示“选好后再发一次”（该消息不发给 Daemon），没有时提示先在电脑上运行 `praxis trust allow`。

未识别的 `/` 命令会直接提示报错而不会发送给模型；需要发送以 `/` 开头的原文时请用 `//` 开头（例如 `//path`）。

| 命令 | 作用 |
| --- | --- |
| `/overview` | 显示 Daemon 总览卡（进程健康状况，运行中 / 等待审批 / 空闲会话及快速切换按钮）。 |
| `/bots [archived]` | 选择或关注已授权的全局 Bot 或当前工作区的 Bot。加 `archived` 同时显示已归档的 Bot。 |
| `/archive` / `/unarchive [id]` | 归档当前会话或 Bot，或按 ID 恢复。省略 ID 时恢复本聊天最近一次归档的条目。 |
| `/sessions [筛选] [archived]` | 默认列出当前工作区的普通会话。未选项目时列出全部可信工作区的会话。用工作区名或路径筛选，`--all` 查看全部工作区，`archived` 包含已归档会话。 |
| `/new [--worktree\|-w]` | 在当前工作区新建并绑定一个会话（未绑定工作区时弹出选择卡）；带 `--worktree` 或 `-w` 时创建隔离 git worktree。 |
| `/agent [profile]` | 列出配置的外部 ACP Agent Profile（OpenCode / Pi / Codex / Claude / Cursor / Kilo）并提供一键启动卡片，或直接按指定 profile 创建并绑定会话（需 `control` 权限）。 |
| `/advisor [问题]` | 为当前会话生成 `prompt` 交接摘要，创建同工作区新会话并切为只读 `plan` 模式（`SetMode(plan)` + `SetPermissions(read-only)`），绑定并关注后带着交接摘要与可选问题启动分析回合。 |
| `/fork [prompt]` | 从当前会话派生分叉（可选传入首条消息）并切换过去。 |
| `/watch [session_id]` / `/unwatch [session_id]` | 关注或取消关注会话；与当前发送目标解耦，切换到其他会话后仍会接收已关注会话的回复卡、进度和审批卡片。 |
| `/workspace` | 列出已信任的工作区。重选当前工作区会保留活跃会话，选择其他工作区会解除原会话绑定。 |
| `/model [文字]` | 用 `models/list` 发模型卡（每页 10 个，按钮绑定原会话，防切换后误改）。精确匹配 key/id 直接切换，其余按子串筛选。 |
| `/mode [build\|plan]` | 显示按钮或直接设置当前会话模式。 |
| `/effort [none\|minimal\|low\|medium\|high\|xhigh\|max]` | 同 `/mode`，用于推理 effort。 |
| `/permissions [预设] [--network\|--no-network] [--gpu\|--no-gpu] [--writable <目录>]` | 打开权限设置卡（含四个预设及网络 / GPU 开关，按钮绑定原会话）或直接通过参数设置。 可选 `auto`（新版默认）、`low`（低权限模式）、`read-only`、`full-access`。低权限模式下，可允许一次或在本会话记住同一条命令。 |
| `/behavior [queue\|steer\|redirect]` | 设置会话运行中收到普通消息的默认处理方式（排队、补充或改向）。 |
| `/outline` | 在帮助或历史卡片点“回复目录”，按时间倒序选取已完成的回复。长答复可翻页，点“返回回复目录”回到原页。 |
| `/handoff [--file 路径]... [--through-seq N] [--before N] [--after N] [--format prompt\|bundle] [说明]` / `/handoff show <ID>` | 通过 `session/handoff`（需 `read`+`message`）或 `session/handoffRead`（需 `read`）生成或查看跨 Agent 交接总结与可选文件快照；支持卡片分页、一键发送可复制纯文本、按段通过 `artifacts/read` 读取附件；绑定原会话与工作区并拒绝陈旧卡片，绝不自动发送给未知 Agent。 |
| `/search <关键词> [--backend auto\|mcp\|crw\|firecrawl\|praxis] [--limit N]` | 通过 `web/search` 搜索网页，分页展示并过滤非 `http://`/`https://` 链接，支持一键抓取与引用到原会话。 |
| `/fetch <URL> [--raw]` | 通过 `web/fetch` 读取网页正文；结果截断且含 `output_id` 时支持通过 `artifacts/read` 分页读取完整归档，支持引用。 |
| `/scrape <URL> [--backend auto\|local\|mcp\|crw\|firecrawl] [--full] [--max-length N]` | 通过 `web/scrape` 抓取元数据、Markdown 和安全链接（HTTP/MCP 错误直接展示，不静默回退），支持归档读取与引用。 |
| `/map <URL> [--search 词] [--limit N] [--include 路径] [--exclude 路径] [--backend ...]` | 通过 `web/map` 发现同源链接，分页展示并支持一键抓取与引用。 |
| `/crawl <URL\|job_id> [--limit N] [--max-depth N] [--include 路径] [--exclude 路径] [--backend crw\|firecrawl\|mcp]` | 通过 `web/crawl` 启动爬取任务（需 `message` 权限）或查询 `job_id` 状态（`read` 权限可用，也支持 `/crawl status <job_id>`）。点“刷新状态”异步更新卡片并使旧引用失效。 |
| `/history [more]` | 通过 `session/historyPage` 分页查看会话历史摘要。 |
| `/queue [clear]` / `/drop <#seq>` | 查看队列、清除可删除的待交付消息或删除指定条目。已保留的 Agent 汇报单独计数。清空时跳过跨会话和定时消息。 |
| `/steer #12` / `/queue #12` / `/redirect #12` | 使用 `/queue` 显示的序号，将原消息补充到当前回合、排队或打断并改做。空闲且队列未暂停时，排队会立即开始处理。可调整的本机 Agent 消息保留原发送者和正文。 |
| `/goal [文字\|clear]` | 查看、设置或清除当前会话目标。 |
| `/auto [off \| unlimited \| turns=N \| time=1h \| interval=10m \| cost=5] [目标]` | 开启、原地修改或关闭 Auto 模式（支持 `unlimited`、`0`/`none` 清除单项限制及行内直接给目标）。 |
| `/overnight time=8h interval=10m [目标]` | 跨批次持续迭代。两个命令都支持 `interval`。从上次自动唤醒开始计时，提前结束就等到点，到点仍在运行就等结束后只续一次。`/auto interval=0` 取消间隔，`/overnight off` 停止续跑。 |
| `/compact` / `/fold` / `/unfold` / `/reload` / `/diff` / `/name <名字>` | 压缩上下文、折叠/展开输出、重载工作区配置、查看工作区 diff 或命名会话。 |
| `/logs [N]` | 提示在主机本地运行 `praxis logs --lines N`。Daemon 不允许远程渠道读取日志。 |
| `/revert` | 通过 `session/revert` 撤销上一轮文件改动（需要确认时推送审批卡）。 |
| `/btw <问题>` | 对当前绑定会话发起 `session/btw` 旁路提问（运行中回合期间也可直接调用），安全分段回复。 |
| `/verify [重点]` | 通过 `session/btw` 发起只读核验提示词，核对上一轮回复中的文件路径、行号、符号名与事实性陈述。 |
| `/attention` | 汇总非归档的待处理会话（等待决策、目标受阻或执行失败），提供一键「切换」和「关注」按钮。 |
| `/trace` | 汇总本会话及子代理的请求数、Token、缓存和费用。最近回合只列当前会话，未报告的用量显示为 `—`。 |
| `/status` | 已绑定会话时显示会话状态、有效权限、上下文预算、累计用量（请求数、Token 与费用）、目标与 Auto 进度；未绑定时显示 Daemon 状态。 |
| `/steer <文字>` | 调用 `inbox/steer`；Daemon 把消息留下而不开始回合时，这里也不开始。 |
| `/redirect <文字>` | 调用 `inbox/redirect`；这个聊天没有进行中的回合时在本地被拒绝。 |
| `/cancel` | 调用 `turn/cancel`。 |
| `/refine [global]` | 让 Daemon 整理项目（或加上 `global` / `--global` 整理全局）记忆，写入前先发确认卡。 |
| `/help` | 打开双列菜单。按分组查看命令，直接进入会话、工作区、状态、历史、队列或设置，点「返回帮助」回到首页。 |

`/model`、`/mode`、`/effort` 都需要已有会话和 `control` 权限，Daemon 的错误（如 `denied`）原样回复为文字。

`client_msg_id` 是飞书的 `message_id`。`origin` 是 `{"channel":"feishu","user":"<owner open_id>"}`。写入确认先到的回答生效。之后再点，卡片改成已经有人回答。

回复卡按 `(sessionId, turnId)` 隔离并显示会话名及实时的工具执行、重试、配额暂停和审批状态。运行卡显示最新输出、当前步骤、工具调用次数和从回合开始的耗时。长回复完成后可在原卡翻页，切换会话后仍可查看原回合。实时模式每 15 秒检查一次，空闲满 15 秒时更新耗时，不轮询 Daemon。文字到来时最多每秒更新一次，回合结束时再立即更新一次，只有最终卡片写入失败时才发文字。导航在 2.5 秒内完成时由回调直接替换原卡。超时先提示正在处理，完成后按消息 ID 更新原卡。

进行中的回复卡有“刷新”、“改为手动刷新”/“改为实时刷新”和“取消”三个按钮。手动刷新时，卡只在回合开始、点“刷新”或切换模式、回合结束时更新；期间收到的文字先留着，下次刷新时一并显示。这个模式对所有回复卡和之后的回合生效，并保存在状态文件里。在已结束的回合的卡上点“刷新”，会提示卡上已经是最终内容。

请使用支持 `session/subscribe` 的 `snapshot_only: true` 参数和 `session/historyPage` 的 Daemon。启动或重连时，bridge 通过 `sessions/list` 找到进行中的回合，用进度快照恢复卡片，不回放历史。模型重试时，若 `rollback: true`，卡片会撤回尚未提交的正文和思考内容。长回复翻页只读取原回合，恢复未决审批仍使用 `session/history`。

状态文件是版本 5，保存 watch 游标、`chat_id` 到 `{ workspace, session_id }` 的绑定、`watched` 关注列表、Bot 草稿 `botDrafts`、回复卡刷新模式 `liveRefresh` 与忙时交付策略 `behavior`。更旧的文件会被拒绝，不迁移。

## 开发

`server/rpc-types.ts` 由 Daemon 的 JSON Schema 生成。升级 Praxis 后，用新的二进制重新生成：

```bash
PRAXIS=/path/to/praxis bun run generate:types
```

脚本执行 `praxis daemon schema`（未设置 `PRAXIS` 时用 `PATH` 上的 `praxis`）。不要手改生成的文件。

### 模块覆盖与验证边界

使用本地 Daemon 执行 `PRAXIS_BIN=/absolute/path/to/praxis bun test`。请核对 `test/daemon-bridge.test.ts` 中的六项集成测试都已运行。找不到可执行文件时，Bun 会跳过这组测试。

| 模块 | 核对内容 | `test/` 下的测试文件 |
| --- | --- | --- |
| 连接与恢复 | RPC 握手、断线重连、会话绑定和订阅游标恢复 | `rpc.test.ts`、`startup.test.ts`、`store.test.ts` |
| 会话与审批 | 工作区选择、忙时排队、权限和审批目标 | `session.test.ts`、`daemon-bridge.test.ts` |
| 飞书与 Telegram | 身份校验、回调路由、消息渲染和实时更新 | `channel.test.ts`、`telegram-channel.test.ts`、`telegram-render.test.ts`、`live-replies.test.ts` |
| 操作与附件 | 交接目标、文件、网页检索结果和论坛操作 | `handoff-card.test.ts`、`file-card.test.ts`、`web-card.test.ts`、`forum-card.test.ts` |

集成测试启动使用隔离状态目录的本地真实 Daemon，模拟平台和模型响应。测试未覆盖真实飞书或 Telegram 账号收发、跨物理主机 SSH 和已发布安装包。`bun run build` 在本机编译两个渠道共用的 `dist-aot/praxis-bridge`。
