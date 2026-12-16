import fs from 'node:fs';
import path from 'node:path';
import { APP_DATA_DIR } from './state.mjs';

const LOGS_ROOT = path.join(APP_DATA_DIR, 'logs');
const STEP_RE = /^(\S+)\s+\[info\]\s+\[trae-chat-core\]\s+calculate step durations total:\s*(\d+),\s*rs:\s*(\d+),\s*fe:\s*(\d+),\s*network:\s*(\d+),\s*svr:\s*(\d+),\s*llm:\s*(\d+),\s*client:\s*(\d+),\s*hop:\s*(\d+),\s*(\{.*\})\s*$/;
const CREDITS_RE = /credits mutation refresh completed\s*(\{[^}]*\})/;

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readTail(file, maxBytes = 3 * 1024 * 1024) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return '';
  }
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
  } catch {
    return '';
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** 列出最近的 renderer.log（按修改时间倒序） */
export function listRendererLogs(maxSessionDirs = 3) {
  let dirs;
  try {
    dirs = fs.readdirSync(LOGS_ROOT)
      .filter((name) => /^\d{8}T/.test(name))
      .sort()
      .reverse()
      .slice(0, maxSessionDirs);
  } catch {
    return [];
  }
  const files = [];
  for (const dir of dirs) {
    const sessionPath = path.join(LOGS_ROOT, dir);
    let windows;
    try {
      windows = fs.readdirSync(sessionPath).filter((name) => /^window\d+$/.test(name));
    } catch {
      continue;
    }
    for (const win of windows) {
      const file = path.join(sessionPath, win, 'renderer.log');
      try {
        const stat = fs.statSync(file);
        files.push({ file, mtimeMs: stat.mtimeMs, session: dir, window: win });
      } catch {
        // 该窗口没有 renderer.log
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

/** 解析 `calculate step durations total: ... {json}` 汇总行 */
export function parseStepSummaryLine(line) {
  const match = STEP_RE.exec(line);
  if (!match) return null;
  let timings = {};
  try {
    timings = JSON.parse(match[10]);
  } catch {
    return null;
  }
  const at = match[1];
  const atMs = Date.parse(at);
  const totalMs = num(match[2]);
  const rr17 = num(timings.rs_17_before_request_llm);
  const rr18 = num(timings.rs_18_llm_response_first_token);
  const clientTtftMs = rr17 != null && rr18 != null && rr18 >= rr17 ? Math.round(rr18 - rr17) : null;
  const serverMs = num(timings.svr_11_server_processing_time);
  const firstSseMs = num(timings.svr_10_first_sse_event_timing);
  const ttftMs = num(match[7]);
  const decodeMs = num(match[6]);
  return {
    at,
    atMs: Number.isFinite(atMs) ? atMs : Date.now(),
    file: null,
    totalMs,
    ttftMs,
    decodeMs,
    clientTtftMs,
    serverMs,
    firstSseMs,
    rsMs: num(match[3]),
    feMs: num(match[4]),
    networkMs: num(match[5]),
    clientMs: num(match[8]),
    hopMs: num(match[9]),
    rs18: rr18,
    source: 'renderer.log'
  };
}

/** 读取最近的 LLM 步骤计时（来自 renderer.log） */
export function readRecentSteps(limit = 12) {
  const logs = listRendererLogs(2);
  const steps = [];
  for (const { file } of logs) {
    const text = readTail(file, 2 * 1024 * 1024);
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (!line.includes('calculate step durations total:')) continue;
      const parsed = parseStepSummaryLine(line);
      if (!parsed) continue;
      parsed.file = file;
      steps.push(parsed);
    }
  }
  steps.sort((a, b) => b.atMs - a.atMs);
  // 按时间+数值去重（同一行可能在不同读取里重复）
  const seen = new Set();
  const unique = [];
  for (const step of steps) {
    const key = `${step.atMs}|${step.totalMs}|${step.ttftMs}|${step.decodeMs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(step);
    if (unique.length >= limit) break;
  }
  return unique;
}

/** 从日志中读取最近一次 credits remaining（兜底来源） */
export function readLogRemainingCredits() {
  const logs = listRendererLogs(3);
  let latest = null;
  for (const { file } of logs) {
    const text = readTail(file, 2 * 1024 * 1024);
    if (!text || !text.includes('credits mutation refresh completed')) continue;
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('credits mutation refresh completed')) continue;
      const match = CREDITS_RE.exec(lines[i]);
      if (!match) continue;
      try {
        const payload = JSON.parse(match[1]);
        const remaining = num(payload.remaining);
        const atMs = Date.parse(lines[i].split(' ')[0]);
        if (remaining != null) {
          const entry = {
            remaining,
            at: Number.isFinite(atMs) ? atMs : 0,
            source: 'renderer.log'
          };
          if (!latest || entry.at > latest.at) latest = entry;
        }
      } catch {
        // ignore
      }
      break;
    }
  }
  return latest;
}
