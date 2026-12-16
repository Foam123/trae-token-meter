---
name: token-meter
description: 显示 TRAE 的 token 输出速度（tok/s）、首字延迟（TTFT）、剩余额度/已用额度（credits）以及最近一次 LLM 调用的用量。当用户输入 /token-meter，或询问 token 速度、生成速度、输出速度、tok/s、首字延迟、TTFT、剩余额度、额度、credits、token 用量、最近一次请求用量时使用。
---

# Token 速度与额度

本技能运行插件自带的 Node 脚本，采集 TRAE 的真实 token 用量、服务端计时与剩余额度，输出一张 Markdown 卡片，同时会在 Agent 输入框内注入/更新实时悬浮胶囊（显示 `tok/s` 与 `剩余百分比`，点击展开详情面板）。

## 执行方式

优先运行已安装插件中的脚本（PowerShell）：

```powershell
node "$env:USERPROFILE\.trae-cn\plugins\trae-user-upload\token-meter\0.1.0\scripts\token-meter.mjs" report
```

如果该路径不存在（例如在源码目录中调试），运行源码目录下的脚本（本 SKILL.md 向上两级即插件根目录）：

```powershell
node "<插件根目录>\scripts\token-meter.mjs" report
```

## 参数

- 默认 / `report`：输出完整卡片（额度 + 速度 + TTFT + 最近一次调用 + 会话累计），并确保后台悬浮胶囊已启动
- `speed`：只看输出速度和首字延迟
- `quota`：只看剩余额度
- `widget`：启动/恢复 Agent 输入框内的实时悬浮胶囊（隐藏后台进程持续更新）
- `status`：查看 CDP、后台采集进程、悬浮窗状态、凭据配置和最近采集日志
- `enable-cdp`：在 `~/.trae-cn/argv.json` 写入 `remote-debugging-port`（需要完全重启 TRAE 生效）
- `set-cookie "<Cookie>"`：手动配置 Trae CN 网页 Cookie（精确额度兜底）
- `install [--enable-cdp]` / `uninstall [--disable-cdp]`：安装或卸载插件

## 回复要求

1. 把命令 stdout 输出的 Markdown 卡片原样呈现给用户，不要改写、四舍五入或编造数字。
2. 如果卡片带有“说明”提示（例如未开启 CDP、需要重启 TRAE、需要配置 Cookie），一并转达给用户。
3. 如果命令报错，把错误信息和对应的修复命令告诉用户，不要假装拿到了数据。
4. 用户要求监控一段时间时，按用户给的间隔重复运行 `speed` 或 `report`，并在每次结束后告知关键变化。
