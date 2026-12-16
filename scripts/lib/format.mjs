function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatClock(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  const d = new Date(Number(ms));
  const now = new Date();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export function formatDateTime(ms) {
  if (!Number.isFinite(Number(ms))) return '';
  const d = new Date(Number(ms));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

export function formatMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(2)} s`;
}

export function formatPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return `${n.toFixed(1)}%`;
}

function quotaLine(quota) {
  if (!quota || quota.status === 'unknown') return '**剩余额度**：未知（未获取到额度数据）';
  if (quota.status === 'ok') {
    const parts = [];
    if (quota.used != null && quota.limit != null) {
      parts.push(`已用 ${formatNumber(quota.used)} / 总计 ${formatNumber(quota.limit)}`);
    }
    if (quota.remainingPercent != null) parts.push(`剩余 ${formatPercent(quota.remainingPercent)}`);
    const detail = parts.length ? `（${parts.join('，')}）` : '';
    const sourceLabel = quota.source === 'web' ? '官方接口（网页 Cookie）' : quota.source === 'api' ? '官方接口（IDE Token）' : '官方接口';
    return `**剩余额度**：${formatNumber(quota.remaining)} credits${detail} · 来源：${sourceLabel}`;
  }
  if (quota.status === 'estimated') {
    const value = quota.remainingRounded != null ? quota.remainingRounded : quota.remaining;
    const sourceLabel = quota.source === 'titlebar-dom'
      ? 'Trae 标题栏显示（四舍五入）'
      : quota.source === 'renderer.log' ? '本地日志（可能已过期）' : '本地估算';
    return `**剩余额度**：约 ${formatNumber(value)} credits · 来源：${sourceLabel}`;
  }
  return `**剩余额度**：获取失败（${quota.error || quota.status}）`;
}

function speedLines(snapshot) {
  const { speed } = snapshot;
  const record = speed.latest;
  const step = speed.logStep;
  const lines = [];
  const recordIsPrimary = record && (!step || record.at + 3000 >= step.atMs);
  if (recordIsPrimary) {
    const tps = record.tokPerSec != null
      ? `${record.tokPerSec} tok/s`
      : record.overallTokPerSec != null
        ? `${record.overallTokPerSec} tok/s（含等待首字）`
        : '—';
    const ttft = record.ttftMs != null ? formatMs(record.ttftMs) : (record.decodeMs != null ? '—' : '—');
    lines.push(`**输出速度**：${tps}`);
    lines.push(`**首字延迟 TTFT**：${ttft}（服务端计时）`);
    const tokenParts = [`输出 ${formatNumber(record.outputTokens)} tokens`];
    if (record.inputTokens != null) tokenParts.push(`输入 ${formatNumber(record.inputTokens)} tokens`);
    if (record.cacheReadTokens) tokenParts.push(`缓存读取 ${formatNumber(record.cacheReadTokens)}`);
    if (record.reasoningTokens) tokenParts.push(`推理 ${formatNumber(record.reasoningTokens)}`);
    if (record.model) tokenParts.push(`模型 ${record.model}`);
    lines.push(`**最近一次调用**：${tokenParts.join(' · ')}`);
    if (record.serverMs != null) {
      const decode = record.decodeMs != null ? ` + 生成 ${formatMs(record.decodeMs)}` : '';
      const ttft = record.ttftMs != null ? `TTFT ${formatMs(record.ttftMs)}` : 'TTFT —';
      lines.push(`**计时**：服务端总耗时 ${formatMs(record.serverMs)}（${ttft}${decode}）· ${formatClock(record.at)}`);
    } else {
      lines.push(`**采集时间**：${formatClock(record.at)}`);
    }
    if (step && step.atMs > record.at + 1000) {
      lines.push(`**更新的日志步骤**：TTFT ${formatMs(step.ttftMs)} · 解码 ${formatMs(step.decodeMs)} · 总耗时 ${formatMs(step.totalMs)} · ${formatClock(step.atMs)}（真实 token 尚未捕获）`);
    }
  } else if (step) {
    lines.push('**输出速度**：暂无真实 token 数（未捕获到 CDP 用量事件）');
    lines.push(`**首字延迟 TTFT**：${formatMs(step.ttftMs)}（服务端计时）`);
    lines.push(`**最近步骤计时**：总耗时 ${formatMs(step.totalMs)} · 生成耗时 ${formatMs(step.decodeMs)}${step.clientTtftMs != null ? ` · 客户端首字 ${formatMs(step.clientTtftMs)}` : ''} · ${formatClock(step.atMs)}`);
  } else if (record) {
    lines.push(`**输出速度**：${record.tokPerSec != null ? `${record.tokPerSec} tok/s` : '—'}`);
    lines.push(`**首字延迟 TTFT**：${record.ttftMs != null ? formatMs(record.ttftMs) : '—'}`);
  } else {
    lines.push('**输出速度**：暂无数据');
    lines.push('**首字延迟 TTFT**：暂无数据');
  }

  const usage = speed.sessionUsage;
  if (usage) {
    const parts = [`输入 ${formatNumber(usage.inputTokens)}`, `输出 ${formatNumber(usage.outputTokens)}`];
    if (usage.cacheReadTokens) parts.push(`缓存 ${formatNumber(usage.cacheReadTokens)}`);
    if (usage.credits != null) parts.push(`${formatNumber(usage.credits)} credits`);
    if (usage.model) parts.push(usage.model);
    lines.push(`**当前会话累计**：${parts.join(' · ')} · ${formatClock(usage.at)}`);
  }
  return lines;
}

function hints(snapshot, scriptPath) {
  const out = [];
  if (!snapshot.cdp.reachable) {
    out.push(`未检测到 Trae CDP 端口（${snapshot.cdp.port}）：运行 \`node "${scriptPath}" enable-cdp\` 后完全重启 Trae，才能采集真实 token 速度。`);
  } else if (!snapshot.cdp.pageCount) {
    out.push('CDP 已连接，但没有发现 Trae 对话窗口页面；请确认 Trae 窗口已打开后重试。');
  }
  if (!snapshot.quota || snapshot.quota.status !== 'ok') {
    if (snapshot.quota && (snapshot.quota.status === 'unauthorized' || snapshot.quota.apiError === 'unauthorized')) {
      out.push('凭据已失效：运行 `set-cookie` 更新 Trae CN 网页 Cookie（或 `set-token` 更新 IDE Token）。');
    } else if (snapshot.cdp && snapshot.cdp.reachable) {
      out.push('精确额度需要先捕获登录凭据：本命令已在 Trae 窗口注入采集钩子，发送一条消息后再查询即可自动读取额度；也可以运行 `set-cookie "<Cookie>"` 手动配置。');
    } else {
      out.push('精确额度可配置 Trae CN 网页 Cookie：运行 `set-cookie "<Cookie>"`（浏览器登录 www.trae.cn 后从 DevTools 任意 api.trae.cn 请求复制 Cookie 请求头）。');
    }
  }
  if (!snapshot.speed.latest) {
    out.push('尚未捕获到真实 token 用量：先运行一次本命令（注入采集钩子），发送一条消息后再查询即可看到 tok/s。');
  }
  return out;
}

export function buildCard(snapshot, scriptPath = 'scripts/token-meter.mjs') {
  const lines = [];
  lines.push(`## Token 用量与速度 · ${formatDateTime(snapshot.generatedAt)}`);
  lines.push('');
  lines.push(`- ${quotaLine(snapshot.quota)}`);
  for (const line of speedLines(snapshot)) lines.push(`- ${line}`);
  const extra = hints(snapshot, scriptPath);
  if (extra.length) {
    lines.push('');
    lines.push('**说明**');
    for (const hint of extra) lines.push(`- ${hint}`);
  }
  return lines.join('\n');
}

export function buildQuotaCard(snapshot, scriptPath = 'scripts/token-meter.mjs') {
  const lines = [];
  lines.push(`## Trae 额度 · ${formatDateTime(snapshot.generatedAt)}`);
  lines.push('');
  lines.push(quotaLine(snapshot.quota));
  if (!snapshot.quota || snapshot.quota.status !== 'ok') {
    for (const hint of hints(snapshot, scriptPath)) {
      if (hint.includes('Cookie') || hint.includes('Credential') || hint.includes('CDP')) lines.push(`- ${hint}`);
    }
  }
  return lines.join('\n');
}

export function buildSpeedCard(snapshot, scriptPath = 'scripts/token-meter.mjs') {
  const lines = [];
  lines.push(`## Trae 输出速度 · ${formatDateTime(snapshot.generatedAt)}`);
  lines.push('');
  for (const line of speedLines(snapshot)) lines.push(`- ${line}`);
  const extra = hints(snapshot, scriptPath).filter((hint) => !hint.includes('Cookie'));
  if (extra.length) {
    lines.push('');
    for (const hint of extra) lines.push(`- ${hint}`);
  }
  return lines.join('\n');
}
