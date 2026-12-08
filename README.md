# Grok Bot (Unofficial) for Orca & Mirasim

> **Unofficial community fork（非官方社区 fork）**：本仓库是 [WoYun520/grok-bot-orca-plugin](https://github.com/WoYun520/grok-bot-orca-plugin) 的社区 fork，由 laomeng3399 维护，与 Grok、xAI、Cursor 没有任何关联。
>
> 本次 fork 的改动：删除了未使用的钥匙串提取代码（`src/vendor/grok-bot-sdk/desktop.mjs`），登录链接改走 PowerShell 打开并加 URL 白名单校验；凭证存储暂未改动，仍写本地明文文件（见下方隐私与安全）。

> 把你云端所有的 **Grok Bot** 直接搬进 [Orca](https://www.onorca.dev) 和 [Mirasim](https://mirasim.ai) 里聊天与干活 —— 零中转、保留云端记忆与沙盒，支持侧边栏常驻、双栏大屏工作台、全端历史同步、双向联动与共享 MCP Server。
>
> Bring all your cloud **Grok Bots** directly into **Orca** and **Mirasim** with zero LLM middleman: dual-engine (`grok-bot-sdk` direct + Grok Bot Anywhere fallback), sidebar & full-width workbench, full cross-device cloud history, one-click agent dispatch, and a shared built-in MCP server.

- **Orca 插件**：见下方说明（支持真 SSE 实时推送、截图粘贴/文件拖拽走 GBA 兜底、Git diff 带资料）
- **Mirasim 原生空间应用 + 全局 MCP**：详见 [**`mirasim/README.md`**](./mirasim/README.md)（支持右侧栏原生应用、双栏展开、`@应用` 8 个对话工具、跨端同步与一键派发 Mirasim 会话）

---

## 核心功能 / Features

1. **右侧边栏 + 一键双栏大屏**
   - 平时常驻右侧边栏，按 `Cmd+Shift+G`（Windows/Linux `Ctrl+Shift+G`）随时呼出，底部状态栏实时显示在线状态与未读回复数。
   - 点击顶栏 `⤢` 一键在 Orca 主编辑区打开双栏宽屏工作台（`.grokchat`），搜索与切换全部云端 Bot。
2. **SDK 直连：免开桌面端、全端完整历史与实时推送**
   - 内置零依赖 [`RongleCat/grok-bot-sdk`](https://github.com/RongleCat/grok-bot-sdk)，浏览器授权登录一次即可直连云端。
   - 拉取包含手机端、网页端、Orca 的完整云端记录，支持顶部 `↑ 加载更早记录` 翻页。
   - 实时显示云端 Bot 思考状态与主动推送消息，收到回复自动弹系统通知（可一键静音）。
3. **截图直接粘贴、文件直接拖入**
   - 输入框支持 `Cmd+V` 粘贴截图与拖拽本地文件；发附件或存草稿时自动走 Grok Bot Anywhere 通道（若未启动会在后台自动拉起并重试）。
4. **一键喂资料给云端 Bot（`📎 带资料`）**
   - 点一下即可把「当前正在做的项目改动」「Orca 里其他 Bot 刚才的回复」或「项目里的文件」带入本次提问，短内容自动附带、长内容自动打包成附件，不弄脏输入框。
5. **一键把云端回复派给 Orca 执行（`派发给 Orca ▾`）**
   - 每条云端回复下方直接提供一键按钮（交给指定 Orca Bot 或当前项目新开 Chat 执行），高级区可修改指令、切换工作区、选择 Agent 引擎或发给运行中的终端；也支持一键「复制」和「存为 MD」。
6. **多 Bot 并行对比（`多发`） & 自定义快捷指令**
   - 一次勾选最多 6 个 Bot 群发同一问题，同屏对比回答。
   - 为每个 Bot 单独保存常用指令胶囊，点一下即可套用。
7. **内置 `grok-bot` MCP Server（6 个工具）**
   - 安装插件后，Orca 里所有 AI Agent / Bot 均可直接调用云端 Grok Bot：
     - `list_grok_bots` — 搜索与列出全部云端 Grok Bot
     - `ask_grok_bot` — 向指定 Bot 提问并等待回复（支持附本地文件）
     - `draft_grok_bot` — 创建草稿不立即发送
     - `get_grok_bot_history` — 读取完整云端聊天历史
     - `list_grok_bot_files` — 查看 Bot 云端沙盒文件
     - `list_grok_bot_skills` — 查看 Bot 云端已配置技能

---

## 安装方式 / Install

需要 **Orca `>= 1.4.291`** 与 **Node.js `>= 20`**。

```bash
# 从 GitHub 安装（首次会展示权限清单，确认后加上提示的 --approve 参数完成授权）
orca plugin install laomeng3399/grok-bot-orca-plugin
```

或直接克隆到本地安装：

```bash
git clone https://github.com/laomeng3399/grok-bot-orca-plugin.git
orca plugin install ./grok-bot-orca-plugin
```

### 首次使用

1. 在 Orca 右侧边栏点击 **Grok Bot** 图标（或按 `Cmd+Shift+G`）。
2. 点击 **「登录 Grok Bot SDK（推荐）」**，在浏览器完成一次授权登录，即可直接与所有云端 Bot 对话。
3. **可选**：如果你需要向云端 Bot **发送本地图片/文件** 或 **创建草稿**，安装并登录 [Grok Bot Anywhere](https://github.com/RongleCat) 桌面端即可（未打开时插件会自动在后台拉起）。

---

## Mirasim 支持 / Mirasim Support

本仓库同时提供 **Mirasim 原生空间应用（`kind: "app"`）** 与共享的全局 **`grok-bot` MCP Server**，位于 [`mirasim/`](./mirasim/) 目录，与 Orca 版复用同一套 `src/vendor/grok-bot-sdk` 与 `src/mcp-server.mjs`：

```bash
# 一句话安装（自动拉取仓库、装好空间应用与全局 MCP，并弹出浏览器完成授权）
curl -fsSL https://raw.githubusercontent.com/laomeng3399/grok-bot-orca-plugin/main/mirasim/install.sh | bash -s -- --login

# 如果本机已登录过 Orca 版，直接复用已有凭证（免重新登录）：
curl -fsSL https://raw.githubusercontent.com/laomeng3399/grok-bot-orca-plugin/main/mirasim/install.sh | bash -s -- --login --import-existing
```

| 能力 | Orca 插件 | Mirasim 原生空间应用 + MCP |
|---|---|---|
| 侧栏面板 & 双栏宽屏工作台 | ✅ 右侧栏 + `.grokchat` 双栏 + `Cmd+Shift+G` | ✅ 右侧栏「应用」+ 一键双栏展开 + `⌘K` |
| 云端直连 & 全端完整历史 | ✅ `grok-bot-sdk` 直连 + 向上翻页 | ✅ `functions.js` 直连 + 向上翻页 |
| 实时状态与回复更新 | ✅ 原生 SSE 长连接推送 | ✅ 两档自适应轮询（隐藏自动停表） |
| 多 Bot 并行对比 & 快捷指令 | ✅ 最多 6 个 Bot + 每 Bot 胶囊 | ✅ 最多 6 个 Bot + 每 Bot 胶囊 |
| 带资料 & 派发给本地 Agent | ✅ Git diff / 项目文件 / Bot 回复 → Orca Chat/终端 | ✅ 空间事项资料 → 派发 Mirasim 会话 / 转事项 / 存 MD |
| 粘贴截图 / 本地文件附件 | ✅ 自动走本机 GBA 通道 | 🟡 通过共享 `grok-bot` MCP Server（走本机 GBA） |
| 独有扩展能力 | 状态栏未读角标、系统通知 | `@应用[Grok Bot]` 8 个对话工具、手机/网页端空间同步 |

完整安装、权限说明与 Clash/Fake-IP 排障详见 [**`mirasim/README.md`**](./mirasim/README.md)。

---

## 隐私与安全 / Privacy & Security

- **零中转、零遥测**：插件直接与你的 Grok Bot 云端接口（或本机 Grok Bot Anywhere）通信，不经过任何第三方服务器，不收集任何数据。
- **凭证仅保存在本机**：SDK 授权凭证写入 `~/.config/orca-grok-bot-sdk/credentials.json`（文件权限 `0600`），绝不写入项目目录或插件目录。
- **凭证存在系统钥匙串**：SDK 授权凭证存在 Orca 的 `secrets:own` 系统钥匙串里，不再写本地明文文件；MCP 服务器需要时由 worker 通过本机回环通道临时给它 accessToken，refreshToken 永不出钥匙串。旧的 `~/.config/orca-grok-bot-sdk/credentials.json` 首次启动时会自动导进钥匙串然后删掉。
- **最小化权限声明**：所有 Orca 能力声明均可在 [orca-plugin.json](./orca-plugin.json) 中公开审计。

---

## 开发与测试 / Development

本插件无构建步骤（No-build），直接由 Orca 加载 TypeScript / ESM 源码：

```bash
# 校验插件清单与贡献项
orca plugin validate .

# 运行全部单元测试（Worker + SDK 适配 + MCP Server）
orca plugin test .

# 静态检查自定义编辑器与面板
orca plugin check .

# 本地热重载开发
orca plugin dev watch .
```

---

## 致谢与许可 / Credits & License

- 本项目基于 **MIT License** 开源，详见 [LICENSE](./LICENSE)。
- 内嵌的零依赖 SDK 来自 [`RongleCat/grok-bot-sdk`](https://github.com/RongleCat/grok-bot-sdk)（MIT License，保留原许可证于 [`src/vendor/grok-bot-sdk/LICENSE`](./src/vendor/grok-bot-sdk/LICENSE)）。
