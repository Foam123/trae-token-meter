# trae-token-meter

Trae CN（TraeCode）插件：在 Agent 对话输入框内嵌入悬浮胶囊，实时显示模型输出速度、首字延迟、Token 用量与剩余额度，点击可展开完整详情面板。

所有数据均来自本机 Trae 渲染进程（CDP 断点 + 网络响应 + 标题栏 DOM）和官方额度接口，**不会上传到任何第三方服务器**。

## 截图

输入框内的悬浮胶囊（深色主题）：

<img src="./assets/screenshots/capsule.png" alt="输入框内的 Token Meter 胶囊" width="680">

展开后的详情面板（浅色主题）：

<img src="./assets/screenshots/panel.png" alt="Token Meter 详情面板" width="340">

## 功能特性

- **输入框内悬浮胶囊**：主题自适应玻璃样式，仅在 Agent 对话输入框可见且未被遮挡时显示；折叠时展示 `tok/s` 与剩余额度百分比，点击展开详情面板。
- **真实输出速度**：通过 CDP 断点采集 `fireTokenUsageReceived` 事件，结合服务端计时计算解码速度（tok/s）、整体速度（含 TTFT）、首字延迟（TTFT）。
- **用量统计**：
  - **最近一次调用**：输入 / 输出 tokens、推理 tokens、模型、TTFT / 生成耗时 / 总耗时。
  - **本次会话统计**：按当前会话过滤，统计轮次 / 步数、累计输入 / 输出、缓存读取、缓存命中率、累计 credits、平均 / 峰值 / 最近速度与近期趋势图。
- **额度查询**：优先通过官方接口（网页 Cookie / IDE Token / 页面捕获的 JWT）查询 `credits` 剩余额度，失败时回退到标题栏显示或本地日志估算。
- **后台静默采集**：由隐藏的 `wscript` 启动 Node watcher，无常驻黑色命令窗口。
- **零第三方依赖**：仅依赖 Node.js 22+ 内置的 `fetch` / `WebSocket`。

## 环境要求

- Windows（使用 VBScript 隐藏启动后台进程）
- Trae CN 桌面端（支持版本 `3.4.x` / `1.107.x`）
- Node.js 22 及以上（需内置全局 `WebSocket`）

## 安装与使用

### 1. 获取代码

```powershell
git clone https://github.com/Foam123/trae-token-meter.git
cd trae-token-meter
```

也可以从 [Releases](https://github.com/Foam123/trae-token-meter/releases) 下载打包好的 `token-meter-share.zip`，解压后得到 `token-meter/` 目录。

### 2. 启用 CDP 并重启 Trae

```powershell
node scripts/token-meter.mjs enable-cdp
```

该命令会在 `~/.trae-cn/argv.json` 写入 `remote-debugging-port: "9222"`（修改前自动备份）。**完全退出并重启 Trae CN** 后生效。

### 3. 启动悬浮窗

```powershell
node scripts/token-meter.mjs widget
```

会立即注入/更新输入框内的胶囊，并在后台启动隐藏的采集进程（每 1.5 秒刷新）。在 Trae 里发送一条消息即可看到实时数据。

### 4. 可选：注册为 Trae 插件

```powershell
node scripts/token-meter.mjs install --enable-cdp
```

将插件复制到 `~/.trae-cn/plugins/trae-user-upload/token-meter/0.1.0/` 并注册到 `installed-plugins.json`，重启 Trae 后可在对话中输入 `/token-meter` 使用内置技能。

卸载：

```powershell
node scripts/token-meter.mjs uninstall --disable-cdp
```

## 命令参考

```text
node token-meter.mjs [report] [--json]               输出完整快照卡片（默认）
node token-meter.mjs speed [--json]                  只看输出速度 / TTFT
node token-meter.mjs quota [--json]                  只看剩余额度
node token-meter.mjs status [--json]                 查看 CDP / 采集进程 / 配置状态
node token-meter.mjs widget                          启动后台采集并注入输入框悬浮胶囊
node token-meter.mjs watch [--interval ms]           前台循环采集并推送悬浮胶囊（一般由 widget 拉起）
node token-meter.mjs daemon                          前台运行采集进程（调试用）
node token-meter.mjs enable-cdp [port]               写入 remote-debugging-port（默认 9222）
node token-meter.mjs disable-cdp                     移除 remote-debugging-port
node token-meter.mjs set-cookie <cookie>             手动配置 Trae CN 网页 Cookie（精确额度兜底）
node token-meter.mjs set-token <token> [--device-id <id>]  配置旧版 IDE Token
node token-meter.mjs clear-credentials               清除已保存的 Cookie / Token
node token-meter.mjs install [--enable-cdp]          安装插件到 ~/.trae-cn/plugins
node token-meter.mjs uninstall [--disable-cdp]       卸载插件、停止后台采集并清理本地数据
```

## 数据与文件

| 路径 | 说明 |
| --- | --- |
| `~/.trae-cn/token-meter-state.json` | 采集到的速度记录、会话账单快照、额度缓存 |
| `~/.trae-cn/token-meter-daemon.log` | 采集进程日志（超过 512KB 自动轮转） |
| `~/.trae-cn/token-meter-watch.pid` / `.vbs` | 后台 watcher 的 PID 与隐藏启动脚本 |
| `~/.trae-cn/token-meter.json` | 可选的 Cookie / IDE Token 配置（仅保存在本机） |
| `~/.trae-cn/argv.json` | Trae 启动参数（写入 CDP 端口，修改前自动备份） |

## 说明与已知行为

- 悬浮窗只会在 Trae 的 Agent 对话输入框处于激活且可见状态时出现。
- “缓存读取”来自 `get_session_usage` 账单响应：账单按**轮次**返回，且在该轮回复完全结束后才会刷新，因此正在进行中的那一轮缓存数据会稍晚补上，命中率会随之自动修正。
- 会话统计只汇总当前会话各轮次的账单与真实调用记录，不会混入其他会话的用量。
- 若精确额度接口不可用，会回退到标题栏显示值或本地日志估算值，并在面板上标注来源。

## 目录结构

```text
token-meter/
├── .trae-plugin/plugin.json      # 插件清单（名称、版本、图标、能力声明）
├── assets/icon.svg               # 插件图标
├── assets/screenshots/           # README 截图（输入框胶囊 / 详情面板）
├── scripts/
│   ├── token-meter.mjs           # CLI 入口：快照、安装、后台采集、悬浮窗推送
│   └── lib/
│       ├── cdp.mjs               # 最小 CDP 客户端与目标发现
│       ├── collector.mjs         # CDP 断点 / 网络响应采集器
│       ├── page-hook.mjs         # 页面 fetch 钩子与 widget 注入
│       ├── widget-client.js      # 输入框内悬浮胶囊前端
│       ├── quota.mjs             # 额度接口查询与凭据解析
│       ├── format.mjs            # Markdown 卡片格式化
│       ├── logs.mjs              # renderer.log 解析
│       └── state.mjs             # 本地状态与配置读写
└── skills/token-meter/SKILL.md   # /token-meter 技能说明
```

## License

[MIT](./LICENSE)
