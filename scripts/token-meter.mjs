#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  TRAE_DIR,
  CONFIG_PATH,
  STATE_PATH,
  DAEMON_LOG_PATH,
  ARGV_PATH,
  PLUGINS_DIR,
  REGISTRY,
  PLUGIN_NAME,
  readState,
  loadConfig,
  saveConfig,
  isPidAlive,
  readCdpPort
} from './lib/state.mjs';
import { probeCdp } from './lib/cdp.mjs';
import { inspectPageUsage, pushWidgetSnapshot } from './lib/page-hook.mjs';
import { parseSessionUsageBody, parseEntitlementBody } from './lib/collector.mjs';
import { getQuota, resolveCredentials, fetchQuotaWithToken } from './lib/quota.mjs';
import { readRecentSteps, readLogRemainingCredits } from './lib/logs.mjs';
import { buildCard, buildQuotaCard, buildSpeedCard, formatDateTime } from './lib/format.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const WATCH_PID_PATH = path.join(TRAE_DIR, 'token-meter-watch.pid');
const WATCH_VBS_PATH = path.join(TRAE_DIR, 'token-meter-watch.vbs');

function freshDaemon(state) {
  const daemon = state && state.daemon;
  if (!daemon || !daemon.pid) return false;
  if (Date.now() - (daemon.heartbeatAt || 0) > 12000) return false;
  return isPidAlive(daemon.pid);
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function summarizePageRecords(records) {
  const turns = [];
  let entitlement = null;
  for (const rec of records || []) {
    const url = String(rec.url || '');
    if (/get_session_usage/i.test(url)) {
      const parsed = parseSessionUsageBody(JSON.stringify(rec.body), rec.at || Date.now());
      if (!parsed.length) continue;
      const agg = {
        at: rec.at || Date.now(),
        sessionId: parsed[0].sessionId || null,
        model: (parsed.find((r) => r.model) || {}).model || null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        credits: 0,
        hasCredits: false
      };
      for (const item of parsed) {
        agg.inputTokens += item.inputTokens || 0;
        agg.outputTokens += item.outputTokens || 0;
        agg.cacheReadTokens += item.cacheReadTokens || 0;
        if (item.credits != null) {
          agg.credits += item.credits;
          agg.hasCredits = true;
        }
        if (!agg.model && item.model) agg.model = item.model;
      }
      if (!agg.hasCredits) agg.credits = null;
      // 同一响应（同一时间/同一 session）合并重复
      const prev = turns[turns.length - 1];
      if (prev && prev.at === agg.at && prev.sessionId === agg.sessionId) {
        prev.inputTokens += agg.inputTokens;
        prev.outputTokens += agg.outputTokens;
        prev.cacheReadTokens += agg.cacheReadTokens;
        if (agg.hasCredits) {
          prev.credits = (prev.credits || 0) + agg.credits;
          prev.hasCredits = true;
        }
      } else {
        turns.push(agg);
      }
    } else {
      const ent = parseEntitlementBody(JSON.stringify(rec.body), rec.at || Date.now());
      if (ent) entitlement = ent;
    }
  }
  return { turns, entitlement };
}

function buildPageSpeedRecord(turn, prevTurn, steps) {
  if (!turn || !(turn.outputTokens > 0)) return null;
  const lowerBound = prevTurn ? prevTurn.at - 1500 : turn.at - 10 * 60 * 1000;
  const upperBound = turn.at + 2000;
  const turnSteps = (steps || []).filter((s) => s && s.atMs > lowerBound && s.atMs <= upperBound);
  let decodeMs = 0;
  let totalMs = 0;
  let ttftMs = null;
  let latestStep = null;
  for (const step of turnSteps) {
    decodeMs += step.decodeMs || 0;
    totalMs += step.totalMs || 0;
    if (!latestStep || step.atMs > latestStep.atMs) {
      latestStep = step;
      ttftMs = step.ttftMs;
    }
  }
  if (decodeMs <= 0) return null;
  const tokPerSec = round1(turn.outputTokens / (decodeMs / 1000));
  const overallTokPerSec = totalMs > 0 ? round1(turn.outputTokens / (totalMs / 1000)) : null;
  return {
    at: turn.at,
    sessionId: turn.sessionId,
    messageId: null,
    model: turn.model,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    totalTokens: turn.inputTokens + turn.outputTokens,
    cacheReadTokens: turn.cacheReadTokens,
    reasoningTokens: 0,
    credits: turn.credits,
    ttftMs,
    serverMs: totalMs > 0 ? totalMs : null,
    decodeMs,
    tokPerSec,
    overallTokPerSec,
    source: 'page-hook'
  };
}

async function buildSnapshot(options = {}) {
  const port = readCdpPort();
  const config = loadConfig();
  const state = readState();
  const page = await inspectPageUsage(port, { timeoutMs: 1000 });
  const reachable = page.reachable;
  const daemonAlive = freshDaemon(state);
  const creds = resolveCredentials(config);

  const pageSummary = summarizePageRecords(page.records);
  const pageTurns = pageSummary.turns;

  // ---- 额度 ----
  const quotaCache = options.quotaCache;
  let quota = null;
  let quotaErrorStatus = '';
  const quotaDueRecheck = Boolean(quotaCache && quotaCache.recheckAt && Date.now() >= quotaCache.recheckAt);
  if (quotaCache && quotaCache.quota && !quotaCache.dirty && !quotaDueRecheck && Date.now() - (quotaCache.at || 0) < 12000) {
    quota = quotaCache.quota;
    quotaErrorStatus = quotaCache.errorStatus || '';
  } else {
  const apiQuota = await getQuota({ config, port, allowCdpCookies: reachable });
  quotaErrorStatus = apiQuota.status === 'unauthorized' ? 'unauthorized' : '';
  if (apiQuota.status === 'ok') {
    quota = apiQuota;
  } else if (page.auth && page.auth.token) {
    try {
      quota = await fetchQuotaWithToken(page.auth.token);
    } catch (err) {
      const status = err && err.quotaStatus ? err.quotaStatus : 'unavailable';
      if (status === 'unauthorized') quotaErrorStatus = 'unauthorized';
      quota = null;
    }
  }
  if (!quota && pageSummary.entitlement && Date.now() - (pageSummary.entitlement.at || 0) < 10 * 60 * 1000) {
    const ent = pageSummary.entitlement;
    quota = {
      status: 'ok',
      source: 'network',
      used: ent.used,
      limit: ent.limit,
      remaining: ent.remaining,
      usedPercent: ent.usedPercent,
      remainingPercent: ent.usedPercent != null ? 100 - ent.usedPercent : null,
      updatedAt: new Date(ent.at).toISOString()
    };
  }
  if (!quota && state.quota && Number.isFinite(state.quota.at) && Date.now() - state.quota.at < 10 * 60 * 1000) {
    const usedPercent = state.quota.usedPercent;
    quota = {
      status: 'ok',
      source: state.quota.source || 'network',
      used: state.quota.used,
      limit: state.quota.limit,
      remaining: state.quota.remaining,
      usedPercent: usedPercent != null ? usedPercent : null,
      remainingPercent: usedPercent != null ? 100 - usedPercent : null,
      updatedAt: new Date(state.quota.at).toISOString()
    };
  }
  if (!quota && state.credits && Number.isFinite(state.credits.at) && Date.now() - state.credits.at < 24 * 3600 * 1000) {
    quota = {
      status: 'estimated',
      source: state.credits.source || 'titlebar-dom',
      remainingRounded: state.credits.remainingRounded,
      remaining: state.credits.remainingRounded,
      at: state.credits.at
    };
  }
  if (!quota) {
    const logRem = readLogRemainingCredits();
    if (logRem) {
      quota = {
        status: 'estimated',
        source: 'renderer.log',
        remainingRounded: logRem.remaining,
        remaining: logRem.remaining,
        at: logRem.at
      };
    } else if (quotaErrorStatus === 'unauthorized') {
      quota = { status: 'unauthorized', error: 'unauthorized' };
    } else if (apiQuota.status !== 'not_configured') {
      quota = apiQuota;
    } else {
      quota = { status: 'unknown' };
    }
  }
  if (quotaErrorStatus === 'unauthorized') quota.apiError = 'unauthorized';
  if (quotaCache) {
    quotaCache.quota = quota;
    quotaCache.errorStatus = quotaErrorStatus;
    quotaCache.at = Date.now();
    quotaCache.dirty = false;
    if (quotaCache.recheckAt && Date.now() >= quotaCache.recheckAt) quotaCache.recheckAt = 0;
  }
  }

  // ---- 速度 ----
  const records = (state.speedRecords || [])
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  const steps = readRecentSteps(20);
  const logStep = steps.length ? steps[0] : null;
  const latestTurn = pageTurns.length ? pageTurns[pageTurns.length - 1] : null;
  const prevTurn = pageTurns.length >= 2 ? pageTurns[pageTurns.length - 2] : null;
  const pageRecord = buildPageSpeedRecord(latestTurn, prevTurn, steps);
  const validRecords = records.filter(isSaneSpeedRecord);
  let latest = validRecords.length ? validRecords[validRecords.length - 1] : null;
  if (pageRecord && isSaneSpeedRecord(pageRecord) && (!latest || pageRecord.at >= (latest.at || 0))) latest = pageRecord;

  const sessionStats = computeSessionStats(state.speedRecords || [], state.sessionUsage || []);
  const sessionRecords = (state.speedRecords || [])
    .filter((r) => r && typeof r === 'object' && r.sessionId && r.sessionId === sessionStats.sessionId)
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  const latestStep = sessionRecords.length ? sessionRecords[sessionRecords.length - 1] : null;
  const sessionUsage = latestStep
    ? {
        at: latestStep.at,
        sessionId: sessionStats.sessionId,
        model: sessionStats.model || latestStep.model,
        inputTokens: sessionStats.inputTokens,
        outputTokens: sessionStats.outputTokens,
        cacheReadTokens: sessionStats.cacheReadTokens,
        credits: sessionStats.credits
      }
    : null;

  return {
    generatedAt: Date.now(),
    cdp: {
      reachable,
      port,
      daemonAlive,
      pageCount: page.pageCount,
      hookAuthCaptured: Boolean(page.auth && page.auth.token),
      daemon: state.daemon || null
    },
    config: {
      cookieConfigured: Boolean(creds.cookie),
      tokenConfigured: Boolean(creds.accessToken),
      configPath: CONFIG_PATH
    },
    quota,
    sessionStats,
    speed: {
      latest,
      logStep,
      steps: steps.slice(0, 5),
      records: records.slice(-10),
      sessionUsage
    }
  };
}

function isSaneSpeedRecord(r) {
  return Boolean(r && r.outputTokens > 0 && r.tokPerSec != null && r.decodeMs > 0 && r.tokPerSec <= 20000
    && (r.overallTokPerSec == null || r.overallTokPerSec <= 10000));
}

function messagePrefix(messageId) {
  if (!messageId) return null;
  const text = String(messageId);
  const idx = text.indexOf(':');
  const prefix = idx > 0 ? text.slice(0, idx) : text;
  return prefix || null;
}

function computeSessionStats(speedRecords, sessionUsage) {
  const all = (speedRecords || [])
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  const valid = all.filter(isSaneSpeedRecord);
  const latestAny = all.length ? all[all.length - 1] : (valid.length ? valid[valid.length - 1] : null);
  const sid = latestAny ? latestAny.sessionId : null;
  const sessionRecords = sid ? all.filter((r) => r.sessionId === sid) : all.slice(-100);
  // 速度指标仍只用通过合理性检查的记录，用量累计用全部记录
  const steps = sessionRecords.filter(isSaneSpeedRecord);

  const sum = (arr, pick) => arr.reduce((acc, item) => acc + (Number(pick(item)) || 0), 0);
  const stepsOut = sum(steps, (r) => r.outputTokens);
  const stepsServerMs = sum(steps, (r) => r.serverMs);
  const avgSpeed = stepsServerMs > 0 ? round1(stepsOut / (stepsServerMs / 1000)) : null;
  const overallList = steps.map((r) => r.overallTokPerSec).filter((v) => Number.isFinite(v));
  const peakSpeed = overallList.length ? round1(Math.max(...overallList)) : null;
  const latest = steps.length ? steps[steps.length - 1] : null;
  const latestStep = sessionRecords.length ? sessionRecords[sessionRecords.length - 1] : null;
  const ttfts = steps.map((r) => r.ttftMs).filter((v) => Number.isFinite(v) && v >= 0);
  const avgTtftMs = ttfts.length ? Math.round(sum(ttfts, (v) => v) / ttfts.length) : null;
  const speedSeries = steps.slice(-14).map((r) => ({
    at: r.at,
    speed: r.overallTokPerSec != null ? round1(r.overallTokPerSec) : round1(r.tokPerSec || 0),
    decode: r.tokPerSec != null ? round1(r.tokPerSec) : null,
    ttftMs: r.ttftMs != null ? r.ttftMs : null,
    outputTokens: r.outputTokens || 0
  }));

  // sessionUsage 记录实际按「轮次」返回用量（session_id 等于该轮消息前缀），
  // 这里只保留属于当前会话的轮次，避免把其他会话的用量算进本次会话统计。
  const turnIds = new Set();
  for (const r of sessionRecords) {
    const prefix = messagePrefix(r.messageId);
    if (prefix) turnIds.add(prefix);
  }
  const currentIds = new Set(turnIds);
  if (sid) currentIds.add(sid);
  const usageTurns = (sessionUsage || [])
    .filter((u) => u && u.inputTokens > 0 && u.sessionId && currentIds.has(String(u.sessionId)))
    .sort((a, b) => (a.at || 0) - (b.at || 0));

  const totalIn = sum(sessionRecords, (r) => r.inputTokens) || sum(usageTurns, (u) => u.inputTokens);
  const totalOut = sum(sessionRecords, (r) => r.outputTokens) || sum(usageTurns, (u) => u.outputTokens);
  const usageCache = sum(usageTurns, (u) => u.cacheReadTokens);
  const stepsCache = sum(sessionRecords, (r) => r.cacheReadTokens);
  const hasCacheData = usageTurns.length > 0 || stepsCache > 0;
  const totalCache = usageCache > 0 ? usageCache : stepsCache;
  const usageCredits = sum(usageTurns, (u) => u.credits);
  const totalCredits = usageCredits > 0 ? usageCredits : sum(sessionRecords, (r) => r.credits);
  const cacheHitPercent = hasCacheData && totalIn > 0 ? round1((totalCache / totalIn) * 100) : null;
  const cacheSeries = usageTurns.slice(-14).map((u) => ({
    at: u.at,
    rate: u.inputTokens > 0 ? round1(((u.cacheReadTokens || 0) / u.inputTokens) * 100) : 0
  }));

  return {
    sessionId: sid,
    model: latestStep ? latestStep.model : (latest ? latest.model : null),
    steps: sessionRecords.length,
    turns: turnIds.size || usageTurns.length,
    inputTokens: totalIn,
    outputTokens: totalOut,
    cacheReadTokens: hasCacheData ? totalCache : undefined,
    cacheHitPercent,
    credits: totalCredits > 0 ? Math.round(totalCredits * 100) / 100 : null,
    stepInputTokens: latestStep ? latestStep.inputTokens : null,
    stepOutputTokens: latestStep ? latestStep.outputTokens : null,
    avgSpeed,
    peakSpeed,
    latestSpeed: latest && latest.tokPerSec != null ? round1(latest.tokPerSec) : null,
    avgTtftMs,
    modelTimeMs: stepsServerMs,
    speedSeries,
    cacheSeries
  };
}

function snapshotToWidgetPayload(snapshot) {
  const q = snapshot.quota || {};
  const r = snapshot.speed ? snapshot.speed.latest : null;
  const step = snapshot.speed ? snapshot.speed.logStep : null;
  const u = snapshot.speed ? snapshot.speed.sessionUsage : null;
  const quota = q.status === 'ok'
    ? { status: 'ok', remaining: q.remaining, used: q.used, limit: q.limit, remainingPercent: q.remainingPercent, source: q.source }
    : q.status === 'estimated'
      ? { status: 'estimated', remainingRounded: q.remainingRounded != null ? q.remainingRounded : q.remaining, source: q.source }
      : { status: q.status || 'unknown' };
  return {
    quota,
    speed: r ? {
      tokPerSec: r.tokPerSec,
      overallTokPerSec: r.overallTokPerSec,
      ttftMs: r.ttftMs,
      decodeMs: r.decodeMs,
      serverMs: r.serverMs,
      outputTokens: r.outputTokens,
      inputTokens: r.inputTokens,
      cacheReadTokens: r.cacheReadTokens,
      credits: r.credits,
      model: r.model,
      source: r.source,
      at: r.at
    } : null,
    step: step ? { ttftMs: step.ttftMs, decodeMs: step.decodeMs, totalMs: step.totalMs, atMs: step.atMs } : null,
    session: u ? {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      credits: u.credits,
      model: u.model,
      at: u.at
    } : null,
    stats: snapshot.sessionStats || null,
    reachable: Boolean(snapshot.cdp && snapshot.cdp.reachable),
    authCaptured: Boolean(snapshot.cdp && snapshot.cdp.hookAuthCaptured),
    generatedAt: snapshot.generatedAt
  };
}

function readWatchPid() {
  try {
    const pid = Number(fs.readFileSync(WATCH_PID_PATH, 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? Math.trunc(pid) : 0;
  } catch {
    return 0;
  }
}

async function ensureBackgroundWatcher(port) {
  const existing = readWatchPid();
  if (existing && isPidAlive(existing)) return { running: true, pid: existing, started: false };
  const cmdLine = `"${process.execPath}" "${SCRIPT_PATH}" watch --interval 1500`;
  // 用 VBScript 的 Run(..., 0, False) 隐藏启动 node，避免出现黑色命令框
  const vbs = `Set sh = CreateObject("WScript.Shell")\r\nsh.Run "${cmdLine.replace(/"/g, '""')}", 0, False\r\n`;
  let started = false;
  try { fs.writeFileSync(WATCH_VBS_PATH, vbs, 'utf8'); } catch { /* ignore */ }
  const ps = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'wscript.exe //B //Nologo "${WATCH_VBS_PATH.replace(/'/g, "''")}"' } | Out-Null`;
  try {
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000, windowsHide: true });
    started = res.status === 0;
  } catch {
    started = false;
  }
  if (!started) {
    try {
      const child = spawn(process.execPath, [SCRIPT_PATH, 'watch', '--interval', '1500'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, TRAE_CDP_PORT: String(port) }
      });
      child.unref();
      started = true;
    } catch {
      // ignore
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 350));
  const pid = readWatchPid();
  return { running: Boolean(pid && isPidAlive(pid)), pid, started: true };
}

async function afterSnapshot(snapshot) {
  if (!snapshot.cdp || !snapshot.cdp.reachable) return;
  const port = readCdpPort();
  try { await ensureBackgroundWatcher(port); } catch { /* ignore */ }
  try { await pushWidgetSnapshot(port, snapshotToWidgetPayload(snapshot)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// argv.json (JSONC) 编辑
// ---------------------------------------------------------------------------

function stripJsoncComments(text) {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) { out += text[i + 1]; i += 2; continue; }
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripTrailingCommas(text) {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) { out += text[i + 1]; i += 2; continue; }
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i += 1; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === '}' || text[j] === ']') { i += 1; continue; }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function readArgvJsonc() {
  let raw = '';
  try {
    raw = fs.readFileSync(ARGV_PATH, 'utf8');
  } catch {
    return {};
  }
  const cleaned = stripTrailingCommas(stripJsoncComments(raw.replace(/^\uFEFF/, '')));
  if (!cleaned.trim()) return {};
  const parsed = JSON.parse(cleaned);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function backupIfExists(file) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, backup);
  return backup;
}

function writeArgvJsonc(config) {
  const backup = backupIfExists(ARGV_PATH);
  fs.writeFileSync(ARGV_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return backup;
}

function enableCdp(port) {
  const config = readArgvJsonc();
  const next = { ...config, 'remote-debugging-port': String(port) };
  if (config['remote-debugging-port'] === String(port)) {
    return { changed: false, backup: null };
  }
  const backup = writeArgvJsonc(next);
  return { changed: true, backup };
}

function disableCdp() {
  const config = readArgvJsonc();
  if (!Object.prototype.hasOwnProperty.call(config, 'remote-debugging-port')) {
    return { changed: false, backup: null };
  }
  const next = { ...config };
  delete next['remote-debugging-port'];
  const backup = writeArgvJsonc(next);
  return { changed: true, backup };
}

// ---------------------------------------------------------------------------
// 安装到 Trae CN 用户插件目录
// ---------------------------------------------------------------------------

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

function installPlugin(options = {}) {
  const manifestPath = path.join(PLUGIN_ROOT, '.trae-plugin', 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const version = manifest.version || '0.1.0';
  const targetDir = path.join(PLUGINS_DIR, REGISTRY, PLUGIN_NAME, version);
  copyDir(PLUGIN_ROOT, targetDir);

  // .success 标记（与 Trae 官方本地安装插件格式一致）
  const successPath = path.join(targetDir, '.success');
  let existingSuccess = null;
  try { existingSuccess = JSON.parse(fs.readFileSync(successPath, 'utf8')); } catch { /* ignore */ }
  const checksum = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).update(String(version)).digest('hex');
  const success = {
    logical_name: `${REGISTRY}:${PLUGIN_NAME}`,
    registry: REGISTRY,
    plugin_name: PLUGIN_NAME,
    version,
    marketplace_plugin_id: (existingSuccess && existingSuccess.marketplace_plugin_id) || crypto.randomUUID(),
    checksum,
    installed_at: String(Math.floor(Date.now() / 1000))
  };
  fs.writeFileSync(successPath, `${JSON.stringify(success, null, 2)}\n`, 'utf8');

  // 写入 installed-plugins.json
  const installedPath = path.join(TRAE_DIR, 'installed-plugins.json');
  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
  } catch {
    snapshot = { code: 0, message: '', data: { runtime: 'local', generated_at: new Date().toISOString(), marketplaces: [] } };
  }
  if (!snapshot || typeof snapshot !== 'object') snapshot = {};
  snapshot.code = snapshot.code ?? 0;
  snapshot.message = snapshot.message ?? '';
  snapshot.data = snapshot.data && typeof snapshot.data === 'object' ? snapshot.data : {};
  snapshot.data.runtime = snapshot.data.runtime || 'local';
  snapshot.data.generated_at = new Date().toISOString();
  if (!Array.isArray(snapshot.data.marketplaces)) snapshot.data.marketplaces = [];
  let marketplace = snapshot.data.marketplaces.find((m) => m && m.marketplace && m.marketplace.name === REGISTRY);
  if (!marketplace) {
    marketplace = { marketplace: { name: REGISTRY }, plugins: [] };
    snapshot.data.marketplaces.push(marketplace);
  }
  if (!Array.isArray(marketplace.plugins)) marketplace.plugins = [];
  const entry = {
    plugin_id: `${REGISTRY}:${PLUGIN_NAME}`,
    registry: REGISTRY,
    name: `${REGISTRY}:${PLUGIN_NAME}`,
    origin_plugin_name: PLUGIN_NAME,
    display_name: manifest.displayName || manifest.name || PLUGIN_NAME,
    description: manifest.description || '',
    version,
    author: manifest.author || { name: 'token-meter', url: '' },
    category: manifest.category || '',
    keywords: Array.isArray(manifest.keywords) ? manifest.keywords : [],
    source: { type: 'trae', path: targetDir },
    interface: manifest.interface || {},
    manifest_json: manifest,
    connector_json: '',
    mcp_servers_json: '',
    remote_mcp_servers_json: '',
    skills_json: ''
  };
  marketplace.plugins = marketplace.plugins.filter((p) => p && p.plugin_id !== entry.plugin_id);
  marketplace.plugins.push(entry);
  const backup = backupIfExists(installedPath);
  fs.writeFileSync(installedPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');

  let cdpResult = null;
  if (options.enableCdp) cdpResult = enableCdp(readCdpPort());

  return { targetDir, installedPath, backup, cdp: cdpResult, version };
}

function uninstallPlugin(options = {}) {
  // 停止后台采集
  const watchPid = readWatchPid();
  if (watchPid && isPidAlive(watchPid)) {
    try { process.kill(watchPid); } catch { /* ignore */ }
  }
  for (const file of [WATCH_PID_PATH, WATCH_VBS_PATH, STATE_PATH, DAEMON_LOG_PATH, CONFIG_PATH]) {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { /* ignore */ }
  }
  // 删除已安装插件目录
  const targetDir = path.join(PLUGINS_DIR, REGISTRY, PLUGIN_NAME, '0.1.0');
  let removedDir = false;
  try {
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      removedDir = true;
    }
  } catch { /* ignore */ }
  // 从 installed-plugins.json 移除条目
  const installedPath = path.join(TRAE_DIR, 'installed-plugins.json');
  let backup = null;
  try {
    const snapshot = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    const marketplaces = snapshot && snapshot.data && Array.isArray(snapshot.data.marketplaces) ? snapshot.data.marketplaces : [];
    let changed = false;
    for (const marketplace of marketplaces) {
      if (!marketplace || !Array.isArray(marketplace.plugins)) continue;
      const before = marketplace.plugins.length;
      marketplace.plugins = marketplace.plugins.filter((p) => !(p && p.plugin_id === `${REGISTRY}:${PLUGIN_NAME}`));
      if (marketplace.plugins.length !== before) changed = true;
    }
    if (changed) {
      backup = backupIfExists(installedPath);
      fs.writeFileSync(installedPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    }
  } catch { /* ignore */ }
  let cdpResult = null;
  if (options.disableCdp) cdpResult = disableCdp();
  return { targetDir, removedDir, backup, cdp: cdpResult };
}

// ---------------------------------------------------------------------------
// 命令实现
// ---------------------------------------------------------------------------

function printHelp() {
  console.log(`token-meter —— Trae CN Token 速度与额度查询

用法:
  node token-meter.mjs [report] [--json]   输出完整快照卡片（默认）
  node token-meter.mjs speed [--json]      只看输出速度 / TTFT
  node token-meter.mjs quota [--json]      只看剩余额度
  node token-meter.mjs status [--json]     查看 CDP / 采集进程 / 配置状态
  node token-meter.mjs widget              启动后台采集并在 Agent 输入框内注入悬浮胶囊
  node token-meter.mjs watch [--interval ms]  后台循环采集并推送悬浮胶囊（由 widget 自动启动）
  node token-meter.mjs daemon              前台运行采集进程（调试用）
  node token-meter.mjs enable-cdp [port]   在 ~/.trae-cn/argv.json 写入 remote-debugging-port（默认 9222）
  node token-meter.mjs disable-cdp         移除 remote-debugging-port
  node token-meter.mjs set-cookie <cookie> 配置 Trae CN 网页 Cookie（精确额度）
  node token-meter.mjs set-token <token> [--device-id <id>]  配置旧版 IDE Token
  node token-meter.mjs clear-credentials   清除已保存的 Cookie / Token
  node token-meter.mjs install [--enable-cdp]  安装插件到 ~/.trae-cn/plugins 并注册到 installed-plugins.json
  node token-meter.mjs uninstall [--disable-cdp]  卸载插件、停止后台采集并清理本地数据`);
}

async function cmdStatus(args) {
  const port = readCdpPort();
  const state = readState();
  const reachable = await probeCdp(port, 700);
  const creds = resolveCredentials(loadConfig());
  const alive = freshDaemon(state);
  const watchPid = readWatchPid();
  const watcherAlive = Boolean(watchPid && isPidAlive(watchPid));
  let logTail = '';
  try {
    const log = fs.readFileSync(DAEMON_LOG_PATH, 'utf8').trim().split(/\r?\n/);
    logTail = log.slice(-6).join('\n');
  } catch {
    logTail = '';
  }
  const status = {
    cdpPort: port,
    cdpReachable: reachable,
    daemonAlive: alive,
    daemon: state.daemon || null,
    watcherAlive,
    watcherPid: watcherAlive ? watchPid : null,
    cookieConfigured: Boolean(creds.cookie),
    tokenConfigured: Boolean(creds.accessToken),
    configPath: CONFIG_PATH,
    statePath: STATE_PATH,
    daemonLog: DAEMON_LOG_PATH,
    records: (state.speedRecords || []).length,
    sessionUsageRecords: (state.sessionUsage || []).length,
    credits: state.credits || null,
    quota: state.quota || null,
    logTail
  };
  if (args.includes('--json')) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  console.log(`CDP 端口: ${port}（${reachable ? '可达' : '不可达'}）`);
  console.log(`Agent 悬浮窗后台: ${watcherAlive ? `运行中 pid=${watchPid}` : '未运行'}`);
  console.log(`断点采集进程: ${alive ? `运行中 pid=${state.daemon.pid}` : '未运行'}`);
  console.log(`网页 Cookie: ${status.cookieConfigured ? '已配置' : '未配置'}；IDE Token: ${status.tokenConfigured ? '已配置' : '未配置'}`);
  console.log(`已记录真实用量: ${status.records} 条；会话用量: ${status.sessionUsageRecords} 条`);
  if (state.credits) console.log(`标题栏额度: ${state.credits.remainingRounded}（${formatDateTime(state.credits.at)}）`);
  if (logTail) console.log(`\n最近采集日志:\n${logTail}`);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const first = rawArgs[0];
  const cmd = !first || first.startsWith('-') ? 'report' : first;
  const args = !first || first.startsWith('-') ? rawArgs : rawArgs.slice(1);
  const json = args.includes('--json');

  switch (cmd) {
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      return;
    case 'report': {
      const snapshot = await buildSnapshot();
      await afterSnapshot(snapshot);
      if (json) console.log(JSON.stringify(snapshot, null, 2));
      else console.log(buildCard(snapshot, SCRIPT_PATH));
      return;
    }
    case 'speed': {
      const snapshot = await buildSnapshot();
      await afterSnapshot(snapshot);
      if (json) console.log(JSON.stringify(snapshot, null, 2));
      else console.log(buildSpeedCard(snapshot, SCRIPT_PATH));
      return;
    }
    case 'quota': {
      const snapshot = await buildSnapshot();
      await afterSnapshot(snapshot);
      if (json) console.log(JSON.stringify(snapshot, null, 2));
      else console.log(buildQuotaCard(snapshot, SCRIPT_PATH));
      return;
    }
    case 'widget': {
      const snapshot = await buildSnapshot();
      const watcher = await ensureBackgroundWatcher(readCdpPort());
      await pushWidgetSnapshot(readCdpPort(), snapshotToWidgetPayload(snapshot));
      console.log(`已启用 Agent 悬浮窗（后台采集: ${watcher.running ? `pid=${watcher.pid}` : '未启动'}）`);
      return;
    }
    case 'status':
      await cmdStatus(args);
      return;
    case 'watch': {
      const existing = readWatchPid();
      if (existing && existing !== process.pid && isPidAlive(existing)) {
        process.exit(0);
      }
      try { fs.writeFileSync(WATCH_PID_PATH, String(process.pid), 'utf8'); } catch { /* ignore */ }
      await new Promise((resolve) => setTimeout(resolve, 120));
      const confirmPid = readWatchPid();
      if (confirmPid && confirmPid !== process.pid && isPidAlive(confirmPid)) process.exit(0);
      const intervalIdx = args.indexOf('--interval');
      const interval = intervalIdx >= 0 ? Math.max(500, Number(args[intervalIdx + 1]) || 1500) : 1500;
      const port = readCdpPort();
      const { MeterCollector } = await import('./lib/collector.mjs');
      const collector = new MeterCollector({ port });
      try { collector.start(); } catch { /* ignore */ }
      const quotaCache = {};
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        try { collector.stop(); } catch { /* ignore */ }
        try {
          if (readWatchPid() === process.pid) fs.unlinkSync(WATCH_PID_PATH);
        } catch { /* ignore */ }
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      let lastCallKey = '';
      while (!stopped) {
        try {
          const snapshot = await buildSnapshot({ quotaCache });
          const latest = snapshot.speed && snapshot.speed.latest;
          if (latest && latest.source === 'debugger') {
            const callKey = `${latest.at}|${latest.outputTokens}|${latest.inputTokens}|${latest.model || ''}`;
            if (callKey !== lastCallKey) {
              if (lastCallKey) {
                // 新一次 LLM 调用完成：尽快刷新额度，并在 2.5 秒后再复核一次
                quotaCache.dirty = true;
                quotaCache.recheckAt = Date.now() + 2500;
              }
              lastCallKey = callKey;
            }
          }
          process.stdout.write(`${JSON.stringify(snapshot)}\n`);
          if (snapshot.cdp && snapshot.cdp.reachable) {
            try { await pushWidgetSnapshot(port, snapshotToWidgetPayload(snapshot)); } catch { /* ignore */ }
          }
        } catch (err) {
          process.stdout.write(`${JSON.stringify({ error: String(err && err.message ? err.message : err), generatedAt: Date.now() })}\n`);
        }
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
      return;
    }
    case 'daemon': {
      const { MeterCollector } = await import('./lib/collector.mjs');
      const port = readCdpPort();
      const collector = new MeterCollector({ port });
      const ok = collector.start();
      if (!ok) process.exit(0);
      const shutdown = () => {
        try { collector.stop(); } catch { /* ignore */ }
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      setInterval(() => {}, 60000);
      return;
    }
    case 'enable-cdp': {
      const port = Number(args.find((a) => /^\d+$/.test(a)) || 9222);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1-65535 的整数');
      const result = enableCdp(port);
      if (result.changed) {
        console.log(`已写入 remote-debugging-port=${port} 到 ${ARGV_PATH}`);
        if (result.backup) console.log(`原文件已备份到 ${result.backup}`);
        console.log('请完全退出并重新启动 Trae CN 使其生效。');
      } else {
        console.log(`remote-debugging-port=${port} 已存在，无需修改。`);
      }
      return;
    }
    case 'disable-cdp': {
      const result = disableCdp();
      if (result.changed) {
        console.log('已从 argv.json 移除 remote-debugging-port；完全重启 Trae CN 后生效。');
        if (result.backup) console.log(`原文件已备份到 ${result.backup}`);
      } else {
        console.log('argv.json 中没有 remote-debugging-port，无需修改。');
      }
      return;
    }
    case 'set-cookie': {
      const value = args.find((a) => !a.startsWith('--'));
      if (!value) throw new Error('用法: set-cookie "<Cookie>"');
      const cookie = value.trim().replace(/^cookie\s*:\s*/i, '');
      if (!cookie) throw new Error('Cookie 为空');
      const config = loadConfig();
      config.cookie = cookie;
      delete config.accessToken;
      delete config.deviceId;
      saveConfig(config);
      console.log(`已保存 Cookie 到 ${CONFIG_PATH}（长度 ${cookie.length}）`);
      return;
    }
    case 'set-token': {
      const deviceIdx = args.indexOf('--device-id');
      let deviceId = '';
      if (deviceIdx >= 0) deviceId = args[deviceIdx + 1] || '';
      const value = args.find((a, i) => !a.startsWith('--') && !(deviceIdx >= 0 && i === deviceIdx + 1));
      if (!value) throw new Error('用法: set-token <token> [--device-id <id>]');
      const config = loadConfig();
      config.accessToken = value.trim().replace(/^authorization\s*:\s*/i, '').replace(/^cloud-ide-jwt\s+/i, '');
      if (deviceId) config.deviceId = deviceId.trim();
      delete config.cookie;
      saveConfig(config);
      console.log(`已保存 IDE Token 到 ${CONFIG_PATH}`);
      return;
    }
    case 'clear-credentials': {
      const config = loadConfig();
      delete config.cookie;
      delete config.accessToken;
      delete config.deviceId;
      saveConfig(config);
      console.log(`已清除 ${CONFIG_PATH} 中的 Cookie / Token`);
      return;
    }
    case 'install': {
      const result = installPlugin({ enableCdp: args.includes('--enable-cdp') });
      console.log(`已安装插件到: ${result.targetDir}`);
      console.log(`已更新插件清单: ${result.installedPath}`);
      if (result.backup) console.log(`原清单已备份到: ${result.backup}`);
      if (result.cdp && result.cdp.changed) console.log(`已写入 CDP 端口到 ${ARGV_PATH}（备份: ${result.cdp.backup || '无'}）`);
      console.log('请完全退出并重新启动 Trae CN；重启后输入 /token-meter 或询问“查一下 token 速度和剩余额度”。');
      return;
    }
    case 'uninstall': {
      const result = uninstallPlugin({ disableCdp: args.includes('--disable-cdp') });
      console.log(result.removedDir ? `已删除插件目录: ${result.targetDir}` : `未找到已安装插件目录: ${result.targetDir}`);
      if (result.backup) console.log(`已从 installed-plugins.json 移除插件条目（备份: ${result.backup}）`);
      console.log('已停止后台采集并清理本地状态/凭据文件。');
      if (result.cdp && result.cdp.changed) console.log(`已从 argv.json 移除 remote-debugging-port（备份: ${result.cdp.backup || '无'}）`);
      console.log('请重启 Trae CN 使卸载生效。');
      return;
    }
    default:
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`token-meter 出错: ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
});
