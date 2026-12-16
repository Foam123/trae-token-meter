import fs from 'node:fs';
import { CdpConnection, discoverTargets } from './cdp.mjs';
import {
  readState,
  writeState,
  DAEMON_LOG_PATH,
  DAEMON_VERSION,
  isPidAlive
} from './state.mjs';

const POLL_INTERVAL_MS = 2500;
const TARGET_RETRY_MS = 12000;
const CONNECT_TIMEOUT_MS = 4000;
const COMMAND_TIMEOUT_MS = 3000;
const SOURCE_FETCH_TIMEOUT_MS = 15000;
const BODY_FETCH_TIMEOUT_MS = 4000;
const PROP_TIMEOUT_MS = 1500;
const RESUME_TIMEOUT_MS = 1200;
const PAUSED_FALLBACK_MS = 1500;
const CREDITS_POLL_MS = 5000;
const MAX_RECORDS = 80;
const MAX_SESSION_USAGE = 30;
const MAX_DEDUPE_WINDOW_MS = 12000;
const NO_CDP_EXIT_MS = 15 * 60 * 1000;

const TARGET_TYPES = new Set(['page', 'webview', 'iframe', 'worker', 'service_worker', 'background_page']);
const TARGET_URL_RE = /workbench|solo-lite|solo\.html|solo\/|ai-modules-chat|trae/i;
const SCRIPT_URL_RE = /ai-modules-chat\/dist\/index\.mjs|solo-lite\/dist\/3927\./i;

const BREAKPOINT_MARKS = [
  { mark: 'fireTokenUsageReceived', max: 2 },
  { mark: 'reportTokenUsage', max: 2 },
  { mark: 'fireMetadataReceived', max: 1 }
];
const MAX_SCRIPTS_PER_TARGET = 20;
const MAX_SCRIPT_SOURCE_LENGTH = 32 * 1024 * 1024;

const NETWORK_URL_RE = /get_session_usage|user_current_entitlement|ide_user_ent_usage|entitlement/i;
const MAX_BODY_LENGTH = 8 * 1024 * 1024;

const TOKEN_FIELD_NAMES = [
  'input', 'output', 'max_tokens', 'maxTokens',
  'input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens', 'prompt_tokens_total', 'promptTokensTotal',
  'output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens', 'completion_tokens_total', 'completionTokensTotal',
  'total_tokens', 'totalTokens', 'last_turn_total_tokens', 'lastTurnTotalTokens',
  'cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_token', 'cached_tokens', 'cachedTokens', 'cache_read_tokens',
  'cache_creation_input_tokens', 'cacheCreationInputTokens',
  'reasoning_tokens', 'reasoningTokens',
  'credits', 'credits_float', 'creditsFloat', 'credit',
  'sessionId', 'session_id', 'message_id', 'messageId', 'reply_to_message_id', 'replyToMessageId',
  '__packet_seq__', 'packet_seq', 'model', 'model_name', 'modelName'
];
const MODEL_FIELDS = ['model', 'model_name', 'modelName', 'request_model'];
const SERVER_TIMING_FIELDS = [
  'server_processing_time', 'platform_first_token_timing',
  'svr_11_server_processing_time', 'svr_06_platform_first_token_timing',
  'svr_10_first_sse_event_timing', 'first_sse_event_timing'
];

function makeWhitelist(keys) {
  const out = {};
  for (const key of keys) out[key] = null;
  return out;
}

const TOKEN_SCALAR_WHITELIST = makeWhitelist(TOKEN_FIELD_NAMES);
const MODEL_WHITELIST = makeWhitelist(MODEL_FIELDS);
const SERVER_TIMING_WHITELIST = makeWhitelist(SERVER_TIMING_FIELDS);

const TRACKING_WHITELIST = {
  sessionId: null,
  session_id: null,
  model: null,
  serverTimingEvents: SERVER_TIMING_WHITELIST,
  chatFirstTokenPayload: { categories: MODEL_WHITELIST }
};

const V2_LOCAL_WHITELIST = {
  e: {
    ...TOKEN_SCALAR_WHITELIST,
    tokenUsage: TOKEN_SCALAR_WHITELIST,
    metadata: {
      ...MODEL_WHITELIST,
      model_smart_selection_meta: MODEL_WHITELIST
    }
  },
  t: null,
  r: {
    sessionId: null,
    session_id: null,
    tracking: TRACKING_WHITELIST,
    chatFirstTokenPayload: { categories: MODEL_WHITELIST }
  }
};

function logLine(message) {
  try {
    fs.mkdirSync(DAEMON_LOG_PATH.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
    try {
      const stat = fs.statSync(DAEMON_LOG_PATH);
      if (stat.size > 512 * 1024) fs.renameSync(DAEMON_LOG_PATH, `${DAEMON_LOG_PATH}.old`);
    } catch {
      // ignore
    }
    fs.appendFileSync(DAEMON_LOG_PATH, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    // ignore
  }
}

function errorMessage(err) {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try { return JSON.stringify(err); } catch { return String(err); }
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function posMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function normalizeModel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function toInt(value) {
  const n = numOrNull(value);
  return n == null ? 0 : Math.max(0, Math.round(n));
}

function pickNumber(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const n = numOrNull(obj[key]);
      if (n != null) return n;
    }
  }
  return null;
}

function hasTokenFields(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return [
    'prompt_tokens', 'completion_tokens', 'total_tokens',
    'input_tokens', 'output_tokens', 'promptTokens', 'completionTokens', 'totalTokens',
    'input', 'output'
  ].some((key) => numOrNull(obj[key]) != null);
}

// ---------------------------------------------------------------------------
// 断点局部作用域解析
// ---------------------------------------------------------------------------

function computeLineColumn(text, index) {
  let line = 0;
  let lastNewline = -1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: index - lastNewline - 1 };
}

function findOccurrences(source, needle, limit) {
  const locations = [];
  let from = 0;
  while (locations.length < limit) {
    const index = source.indexOf(needle, from);
    if (index < 0) break;
    locations.push(computeLineColumn(source, index));
    from = index + needle.length;
  }
  return locations;
}

function readServerTiming(tracking) {
  const events = tracking && tracking.serverTimingEvents && typeof tracking.serverTimingEvents === 'object'
    ? tracking.serverTimingEvents
    : null;
  if (!events) return { serverMs: null, ttftMs: null, firstSseMs: null, decodeMs: null };
  const serverMs = posMs(events.server_processing_time ?? events.svr_11_server_processing_time);
  const ttftMs = posMs(events.platform_first_token_timing ?? events.svr_06_platform_first_token_timing);
  const firstSseMs = posMs(events.svr_10_first_sse_event_timing ?? events.first_sse_event_timing);
  const decodeMs = serverMs != null && ttftMs != null ? Math.max(0, serverMs - ttftMs) : null;
  return { serverMs, ttftMs, firstSseMs, decodeMs };
}

/**
 * 从 fireTokenUsageReceived / fireMetadataReceived 断点的局部作用域提取用量记录。
 * local 典型形如 { e: tokenUsage, t: sessionId, r: { tracking: { serverTimingEvents } } }
 * 或事件总线帧 { e: { sessionId, tokenUsage } }。
 */
export function extractV2Usage(local, ctx = {}) {
  if (!local || typeof local !== 'object') return [];
  const models = ctx.models || new Map();
  const recent = ctx.recent || new Map();
  const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
  const root = local;
  const source = root.e && typeof root.e === 'object' && !Array.isArray(root.e) ? root.e : root;
  const context = root.r && typeof root.r === 'object' ? root.r : null;
  const tracking = context && context.tracking && typeof context.tracking === 'object' ? context.tracking : null;

  const sessionId = String(
    (root.t != null && root.t !== '' ? root.t : null)
    || source.sessionId
    || source.session_id
    || (context && (context.sessionId || context.session_id))
    || (tracking && (tracking.sessionId || tracking.session_id))
    || ''
  ) || null;

  const ctxModel = (tracking && (tracking.model || (tracking.chatFirstTokenPayload && tracking.chatFirstTokenPayload.categories && tracking.chatFirstTokenPayload.categories.model)))
    || (context && context.chatFirstTokenPayload && context.chatFirstTokenPayload.categories && context.chatFirstTokenPayload.categories.model)
    || null;
  if (sessionId && ctxModel) {
    const normalized = normalizeModel(ctxModel);
    if (normalized) models.set(sessionId, normalized);
  }

  const metadata = source.metadata && typeof source.metadata === 'object' ? source.metadata : null;
  if (metadata) {
    const nested = metadata.model_smart_selection_meta && typeof metadata.model_smart_selection_meta === 'object'
      ? metadata.model_smart_selection_meta
      : {};
    const mdModel = metadata.model || metadata.model_name || metadata.modelName || metadata.request_model
      || nested.model || nested.model_name || nested.modelName || null;
    if (sessionId && mdModel) {
      const normalized = normalizeModel(mdModel);
      if (normalized) models.set(sessionId, normalized);
    }
    if (!source.tokenUsage && !hasTokenFields(source)) return [];
  }

  const usage = source.tokenUsage && typeof source.tokenUsage === 'object' ? source.tokenUsage : source;
  if (!usage || typeof usage !== 'object') return [];
  if (!hasTokenFields(usage)) return [];

  const promptRaw = pickNumber(usage, ['prompt_tokens', 'promptTokens', 'input_tokens', 'inputTokens', 'input']);
  const completionRaw = pickNumber(usage, ['completion_tokens', 'completionTokens', 'output_tokens', 'outputTokens', 'output']);
  const totalRaw = pickNumber(usage, ['total_tokens', 'totalTokens']);
  const cacheReadRaw = pickNumber(usage, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_token', 'cached_tokens', 'cachedTokens', 'cache_read_tokens']);
  const reasoningRaw = pickNumber(usage, ['reasoning_tokens', 'reasoningTokens']);
  const creditsRaw = pickNumber(usage, ['credits_float', 'creditsFloat', 'credits', 'credit']);

  const inputTokens = toInt(promptRaw);
  const outputTokens = toInt(completionRaw);
  const totalTokens = Math.max(toInt(totalRaw), inputTokens + outputTokens);
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return [];

  const replyId = usage.reply_to_message_id || usage.replyToMessageId || source.reply_to_message_id || source.replyToMessageId || null;
  const packetSeq = usage.__packet_seq__ != null ? usage.__packet_seq__ : (usage.packet_seq != null ? usage.packet_seq : null);
  const messageId = replyId ? `${replyId}${packetSeq != null ? `:${packetSeq}` : ''}` : (usage.message_id || usage.messageId || null);

  const key = `${sessionId || ''}|${messageId || ''}|${promptRaw ?? ''}:${completionRaw ?? ''}:${totalTokens}`;
  const fingerprint = `${sessionId || ''}|tok:${promptRaw ?? ''}:${completionRaw ?? ''}:${totalTokens}`;
  const timing = readServerTiming(tracking);

  let existing = null;
  for (const [k, entry] of recent) {
    if (now - entry.at > MAX_DEDUPE_WINDOW_MS) {
      recent.delete(k);
      continue;
    }
    if (k === key || k === fingerprint) existing = entry;
  }

  if (existing) {
    // 同一次调用被两个断点命中：用其中带计时的记录补全已有记录
    if (existing.record.timingPending !== false) {
      let changed = false;
      if (timing.serverMs != null && existing.record.serverMs == null) {
        existing.record.serverMs = timing.serverMs;
        changed = true;
      }
      if (timing.ttftMs != null && existing.record.ttftMs == null) {
        existing.record.ttftMs = timing.ttftMs;
        changed = true;
      }
      if (timing.decodeMs != null && existing.record.decodeMs == null) {
        existing.record.decodeMs = timing.decodeMs;
        changed = true;
      }
      if (timing.firstSseMs != null && existing.record.firstSseMs == null) {
        existing.record.firstSseMs = timing.firstSseMs;
        changed = true;
      }
      if (changed) {
        existing.record.timingPending = false;
        recomputeSpeeds(existing.record);
        existing.at = now;
        const idx = recent.get(key) ? key : fingerprint;
        recent.set(idx, existing);
        return [existing.record];
      }
    }
    return [];
  }
  recent.set(key, { at: now, record: null });
  recent.set(fingerprint, { at: now, record: null });

  const model = normalizeModel((sessionId && models.get(sessionId)) || source.model || usage.model || null);
  const record = {
    at: now,
    sessionId,
    messageId: messageId ? String(messageId) : null,
    model,
    inputTokens,
    outputTokens,
    totalTokens,
    cacheReadTokens: toInt(cacheReadRaw),
    reasoningTokens: toInt(reasoningRaw),
    credits: creditsRaw == null ? null : creditsRaw,
    ttftMs: timing.ttftMs,
    serverMs: timing.serverMs,
    decodeMs: timing.decodeMs,
    firstSseMs: timing.firstSseMs,
    tokPerSec: null,
    overallTokPerSec: null,
    timingPending: timing.serverMs == null && timing.ttftMs == null,
    source: 'debugger'
  };
  recomputeSpeeds(record);

  const entry = { at: now, record };
  recent.set(key, entry);
  recent.set(fingerprint, entry);
  if (recent.size > 400) {
    for (const [k, v] of recent) {
      if (now - v.at > 60000) recent.delete(k);
    }
  }
  return [record];
}

function recomputeSpeeds(record) {
  if (record.outputTokens > 0 && record.decodeMs != null && record.decodeMs > 0) {
    record.tokPerSec = Math.round((record.outputTokens / (record.decodeMs / 1000)) * 10) / 10;
  } else {
    record.tokPerSec = null;
  }
  if (record.outputTokens > 0 && record.serverMs != null && record.serverMs > 0) {
    record.overallTokPerSec = Math.round((record.outputTokens / (record.serverMs / 1000)) * 10) / 10;
  } else {
    record.overallTokPerSec = null;
  }
}

// ---------------------------------------------------------------------------
// 网络响应解析
// ---------------------------------------------------------------------------

export function parseSessionUsageBody(text, at = Date.now()) {
  let body;
  try { body = JSON.parse(text); } catch { return []; }
  const candidates = [body, body && body.data, body && body.result, body && body.Result].filter((x) => x && typeof x === 'object');
  for (const candidate of candidates) {
    const usage = candidate.user_usage_group_by_session || candidate.userUsageGroupBySession;
    if (!usage || typeof usage !== 'object') continue;
    const details = Array.isArray(usage.usage_group_details)
      ? usage.usage_group_details.filter((item) => item && typeof item === 'object')
      : Array.isArray(usage.usageGroupDetails)
        ? usage.usageGroupDetails.filter((item) => item && typeof item === 'object')
        : [];
    const items = details.length ? details : [null];
    const sid = usage.session_id != null ? usage.session_id : usage.sessionId;
    const records = [];
    for (const item of items) {
      const info = details.length
        ? (item.extra_info || item.extraInfo || {})
        : (usage.extra_info || usage.extraInfo || {});
      const model = (item && (item.model_display_name || item.modelDisplayName))
        || usage.model_name || usage.modelName || null;
      const credits = numOrNull(details.length
        ? (item && (item.credits_float ?? item.creditsFloat))
        : (usage.credits_float ?? usage.creditsFloat));
      const record = {
        at,
        sessionId: sid != null && sid !== '' ? String(sid) : null,
        model: model ? String(model) : null,
        inputTokens: toInt(info.input_token ?? info.inputToken ?? info.prompt_tokens ?? info.promptTokens),
        outputTokens: toInt(info.output_token ?? info.outputToken ?? info.completion_tokens ?? info.completionTokens),
        cacheReadTokens: toInt(info.cache_read_token ?? info.cacheReadToken ?? info.cache_read_input_tokens),
        credits,
        source: 'billing'
      };
      if (record.inputTokens > 0 || record.outputTokens > 0 || record.cacheReadTokens > 0) {
        records.push(record);
      }
    }
    return records;
  }
  return [];
}

export function parseEntitlementBody(text, at = Date.now()) {
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  const candidates = [body, body && body.data, body && body.result, body && body.Result].filter((x) => x && typeof x === 'object');
  for (const candidate of candidates) {
    const summary = candidate.usage_summary || candidate.usageSummary;
    if (!summary) continue;
    const limit = numOrNull(summary.total_amount ?? summary.totalAmount);
    const used = numOrNull(summary.consumed_amount ?? summary.consumedAmount);
    if (limit == null || used == null || limit < 0 || used < 0) continue;
    if (candidate.is_credits_billing !== true && candidate.isCreditsBilling !== true) continue;
    return {
      at,
      used,
      limit,
      remaining: Math.max(0, limit - used),
      usedPercent: limit > 0 ? Math.min(100, (used / limit) * 100) : null,
      source: 'network'
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 采集器
// ---------------------------------------------------------------------------

export class MeterCollector {
  constructor(options = {}) {
    this.host = typeof options.host === 'string' && options.host ? options.host : '127.0.0.1';
    const port = Number(options.port);
    this.port = Number.isInteger(port) && port > 0 && port < 65536 ? port : 9222;
    this.data = readState();
    this.targets = new Map();
    this.started = false;
    this.pollTimer = null;
    this.heartbeatTimer = null;
    this.persistTimer = null;
    this.ticking = false;
    this.cdpConnected = false;
    this.lastError = null;
    this.lastCdpSeenAt = 0;
    this.breakpointCount = 0;
    this.startedAt = Date.now();
  }

  start() {
    const existing = this.data.daemon;
    if (existing && existing.pid && existing.pid !== process.pid && Date.now() - (existing.heartbeatAt || 0) < 8000 && isPidAlive(existing.pid)) {
      logLine(`已有采集进程在运行 (pid=${existing.pid})，本次退出`);
      return false;
    }
    this.started = true;
    this.startedAt = Date.now();
    this.lastCdpSeenAt = 0;
    this._writeDaemonState();
    logLine(`采集进程启动 pid=${process.pid} port=${this.port}`);
    this.pollTimer = setInterval(() => { this._tick().catch(() => {}); }, POLL_INTERVAL_MS);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastCdpSeenAt > NO_CDP_EXIT_MS && this.lastCdpSeenAt > 0) {
        logLine('长时间未检测到 CDP，自动退出');
        this.stop();
        process.exit(0);
      }
      this._writeDaemonState();
    }, 2000);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
    this._tick().catch(() => {});
    return true;
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    for (const session of [...this.targets.values()]) this._disposeSession(session, 'stop');
    this.targets.clear();
    const daemon = this.data.daemon;
    if (daemon && daemon.pid === process.pid) {
      this.data.daemon = { ...daemon, pid: null, heartbeatAt: 0, stoppedAt: Date.now(), cdpConnected: false };
    }
    writeState(this.data);
    logLine('采集进程停止');
  }

  getStatus() {
    return {
      pid: process.pid,
      version: DAEMON_VERSION,
      startedAt: this.startedAt,
      heartbeatAt: Date.now(),
      cdpConnected: this.cdpConnected,
      targetCount: this.targets.size,
      readyTargets: [...this.targets.values()].filter((s) => s.ready).length,
      breakpointCount: this.breakpointCount,
      creditsRounded: this.data.credits ? this.data.credits.remainingRounded : null,
      lastError: this.lastError
    };
  }

  async _tick() {
    if (!this.started || this.ticking) return;
    this.ticking = true;
    try {
      let discovered;
      try {
        discovered = await discoverTargets({ host: this.host, port: this.port, timeoutMs: 1000 });
      } catch (err) {
        this.cdpConnected = false;
        this.lastError = `CDP 不可达：${errorMessage(err)}`;
        return;
      }
      this.cdpConnected = true;
      this.lastCdpSeenAt = Date.now();
      this.lastError = null;
      const desired = new Map();
      for (const target of discovered.targets || []) {
        if (!this._isEligibleTarget(target)) continue;
        const id = target.id || target.webSocketDebuggerUrl;
        desired.set(id, target);
      }
      for (const [id, session] of [...this.targets.entries()]) {
        if (!desired.has(id)) {
          this._disposeSession(session, 'target-gone');
          this.targets.delete(id);
          logLine(`目标已消失 ${session.target.title || session.target.url}`);
          continue;
        }
        const next = desired.get(id);
        session.target.title = next.title;
        session.target.url = next.url;
      }
      for (const [id, target] of desired) {
        const existing = this.targets.get(id);
        if (!existing) {
          const session = this._createSession(target);
          this.targets.set(id, session);
          this._attachSession(session).catch(() => {});
        } else if (!existing.ready && !existing.connecting && Date.now() - existing.lastAttemptAt >= TARGET_RETRY_MS) {
          this._attachSession(existing).catch(() => {});
        }
      }
      this._writeDaemonState();
    } finally {
      this.ticking = false;
    }
  }

  _isEligibleTarget(target) {
    if (!target || typeof target !== 'object') return false;
    if (!TARGET_TYPES.has(target.type)) return false;
    if (typeof target.webSocketDebuggerUrl !== 'string' || !target.webSocketDebuggerUrl) return false;
    const url = typeof target.url === 'string' ? target.url : '';
    if (/^devtools:|^chrome-extension:|^chrome:\/\//i.test(url)) return false;
    if (!url) return target.type === 'page';
    return TARGET_URL_RE.test(url) || target.type === 'page';
  }

  _createSession(target) {
    return {
      id: target.id || target.webSocketDebuggerUrl,
      target: { ...target },
      conn: null,
      ready: false,
      connecting: false,
      lastAttemptAt: 0,
      breakpoints: new Map(),
      scannedScripts: new Set(),
      queuedScripts: new Set(),
      scanQueue: [],
      scanBusy: 0,
      bufferedScripts: [],
      models: new Map(),
      recent: new Map(),
      network: new Map(),
      paused: false,
      creditsTimer: null,
      creditsInFlight: false,
      disposed: false
    };
  }

  async _attachSession(session) {
    if (!this.started || session.disposed || session.connecting || session.ready) return;
    session.connecting = true;
    session.lastAttemptAt = Date.now();
    const conn = new CdpConnection(session.target.webSocketDebuggerUrl);
    session.conn = conn;
    try {
      await conn.connect({ timeoutMs: CONNECT_TIMEOUT_MS });
      if (!this.started || session.disposed) {
        conn.close();
        return;
      }
      this._wireConnection(session, conn);
      await this._send(session, 'Runtime.enable', {});
      await this._send(session, 'Network.enable', { maxTotalBufferSize: 50_000_000, maxResourceBufferSize: 16_000_000 });
      await this._send(session, 'Debugger.enable', { maxScriptsCacheSize: 50_000_000 });
      if (session.disposed || !conn.connected) throw new Error('目标连接在初始化期间关闭');
      session.ready = true;
      logLine(`已接入目标「${session.target.title || session.target.url}」`);
      const buffered = session.bufferedScripts.splice(0, session.bufferedScripts.length);
      for (const params of buffered) this._scheduleScan(session, params);
      this._pollCredits(session).catch(() => {});
      session.creditsTimer = setInterval(() => { this._pollCredits(session).catch(() => {}); }, CREDITS_POLL_MS);
      if (typeof session.creditsTimer.unref === 'function') session.creditsTimer.unref();
    } catch (err) {
      session.lastError = errorMessage(err);
      session.conn = null;
      session.ready = false;
      try { conn.close(); } catch { /* ignore */ }
      logLine(`接入目标失败「${session.target.title || session.target.url}」：${session.lastError}`);
    } finally {
      session.connecting = false;
    }
  }

  _wireConnection(session, conn) {
    conn.on('close', () => {
      if (session.disposed) return;
      logLine(`目标连接关闭「${session.target.title || session.target.url}」`);
      this._disposeSession(session, 'connection-closed');
      this.targets.delete(session.id);
    });
    conn.on('error', () => {});

    conn.on('Debugger.scriptParsed', (params) => {
      if (!this.started || session.disposed) return;
      if (!session.ready) {
        if (session.bufferedScripts.length < 120) session.bufferedScripts.push(params);
        return;
      }
      this._scheduleScan(session, params);
    });
    conn.on('Debugger.paused', (params) => {
      this._handlePaused(session, params).catch((err) => {
        logLine(`处理断点暂停失败：${errorMessage(err)}`);
      });
    });
    conn.on('Debugger.resumed', () => {
      session.paused = false;
    });

    conn.on('Network.responseReceived', (params) => {
      if (!session.ready || session.disposed) return;
      const requestId = params && params.requestId != null ? String(params.requestId) : '';
      const response = params && params.response;
      if (!requestId || !response || typeof response.url !== 'string') return;
      if (!NETWORK_URL_RE.test(response.url)) return;
      if (session.network.size > 500) {
        const oldest = session.network.keys().next().value;
        if (oldest !== undefined) session.network.delete(oldest);
      }
      session.network.set(requestId, {
        url: response.url,
        status: typeof response.status === 'number' ? response.status : 0,
        mimeType: typeof response.mimeType === 'string' ? response.mimeType : ''
      });
    });
    conn.on('Network.loadingFinished', (params) => {
      this._handleLoadingFinished(session, params).catch(() => {});
    });
    conn.on('Network.loadingFailed', (params) => {
      if (params && params.requestId != null) session.network.delete(String(params.requestId));
    });
  }

  _disposeSession(session, reason) {
    if (!session || session.disposed) return;
    session.disposed = true;
    session.ready = false;
    if (session.creditsTimer) clearInterval(session.creditsTimer);
    session.creditsTimer = null;
    session.breakpoints.clear();
    session.scannedScripts.clear();
    session.network.clear();
    session.bufferedScripts.length = 0;
    const conn = session.conn;
    session.conn = null;
    if (conn) {
      try { conn.close(); } catch { /* ignore */ }
    }
    this._refreshBreakpointCount();
  }

  _refreshBreakpointCount() {
    let count = 0;
    for (const session of this.targets.values()) count += session.breakpoints.size;
    this.breakpointCount = count;
  }

  async _send(session, method, params = {}) {
    const conn = session.conn;
    if (!conn || session.disposed) return null;
    try {
      return await withTimeout(conn.send(method, params), COMMAND_TIMEOUT_MS, method);
    } catch {
      return null;
    }
  }

  // ------------------------- 断点扫描 -------------------------

  _scheduleScan(session, params) {
    if (!params) return;
    const scriptId = params.scriptId != null ? String(params.scriptId) : '';
    const url = typeof params.url === 'string' ? params.url : '';
    if (!scriptId || !url) return;
    if (!SCRIPT_URL_RE.test(url)) return;
    if (session.scannedScripts.has(scriptId) || session.queuedScripts.has(scriptId)) return;
    if (session.scannedScripts.size >= MAX_SCRIPTS_PER_TARGET) return;
    session.queuedScripts.add(scriptId);
    session.scanQueue.push({ scriptId, url });
    this._drainScans(session);
  }

  _drainScans(session) {
    while (!session.disposed && this.started && session.ready && session.scanBusy < 2 && session.scanQueue.length > 0) {
      const item = session.scanQueue.shift();
      session.scanBusy += 1;
      session.scannedScripts.add(item.scriptId);
      this._scanScript(session, item)
        .catch((err) => logLine(`扫描脚本失败 ${item.url}: ${errorMessage(err)}`))
        .finally(() => {
          session.scanBusy = Math.max(0, session.scanBusy - 1);
          session.queuedScripts.delete(item.scriptId);
          if (!session.disposed && session.scanQueue.length > 0) this._drainScans(session);
        });
    }
  }

  async _scanScript(session, item) {
    const conn = session.conn;
    if (!conn || session.disposed) return;
    const response = await withTimeout(
      conn.send('Debugger.getScriptSource', { scriptId: item.scriptId }),
      SOURCE_FETCH_TIMEOUT_MS,
      'Debugger.getScriptSource'
    );
    if (session.disposed) return;
    const source = response && typeof response.scriptSource === 'string' ? response.scriptSource : '';
    if (!source || source.length > MAX_SCRIPT_SOURCE_LENGTH) return;
    let totalSet = 0;
    for (const { mark, max } of BREAKPOINT_MARKS) {
      const locations = findOccurrences(source, mark, Math.max(max * 3, 4));
      let setForMark = 0;
      for (const location of locations) {
        if (session.disposed || setForMark >= max) break;
        const breakpointId = await this._setBreakpointAt(session, item.scriptId, item.url, location);
        if (breakpointId) {
          session.breakpoints.set(breakpointId, { scriptId: item.scriptId, url: item.url, mark, lineNumber: location.line });
          setForMark += 1;
          totalSet += 1;
        }
      }
    }
    if (totalSet > 0) {
      this._refreshBreakpointCount();
      logLine(`已下断点 ${totalSet} 个（${item.url}）`);
      this._writeDaemonState();
    } else {
      logLine(`脚本未找到用量断点标记：${item.url}`);
    }
  }

  async _setBreakpointAt(session, scriptId, url, location) {
    const conn = session.conn;
    if (!conn) return null;
    try {
      const result = await withTimeout(
        conn.send('Debugger.setBreakpoint', { location: { scriptId, lineNumber: location.line, columnNumber: location.column } }),
        COMMAND_TIMEOUT_MS,
        'Debugger.setBreakpoint'
      );
      if (result && result.breakpointId) return result.breakpointId;
    } catch {
      // fallback below
    }
    try {
      const fallback = await withTimeout(
        conn.send('Debugger.setBreakpointByUrl', { lineNumber: location.line, columnNumber: location.column, url }),
        COMMAND_TIMEOUT_MS,
        'Debugger.setBreakpointByUrl'
      );
      if (fallback && fallback.breakpointId) return fallback.breakpointId;
    } catch {
      // ignore
    }
    return null;
  }

  async _handlePaused(session, params) {
    if (!session || session.disposed || !session.conn) return;
    session.paused = true;
    let resumed = false;
    const resume = async () => {
      if (resumed || session.disposed || !session.conn) return;
      resumed = true;
      session.paused = false;
      try {
        await withTimeout(session.conn.send('Debugger.resume'), RESUME_TIMEOUT_MS, 'Debugger.resume');
      } catch {
        // ignore
      }
    };
    const fallbackTimer = setTimeout(() => { resume().catch(() => {}); }, PAUSED_FALLBACK_MS);
    if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
    try {
      const callFrame = params && Array.isArray(params.callFrames) ? params.callFrames[0] : null;
      if (!callFrame) return;
      const scopeChain = Array.isArray(callFrame.scopeChain) ? callFrame.scopeChain : [];
      const localScope = scopeChain.find((scope) => scope && scope.type === 'local');
      if (!localScope || !localScope.object || !localScope.object.objectId) return;
      const local = await this._readProperties(
        session,
        localScope.object.objectId,
        1,
        { visited: 0 },
        { maxDepth: 5, budget: 650, maxChildren: 120 },
        V2_LOCAL_WHITELIST
      );
      const records = extractV2Usage(local, { models: session.models, recent: session.recent, now: Date.now() });
      for (const record of records) this._recordSpeed(record);
    } catch (err) {
      logLine(`读取断点作用域失败：${errorMessage(err)}`);
    } finally {
      clearTimeout(fallbackTimer);
      await resume();
    }
  }

  async _readProperties(session, objectId, depth, state, limits, whitelist) {
    if (!whitelist || !objectId || session.disposed || !session.conn) return undefined;
    const maxDepth = limits.maxDepth || 4;
    const budget = limits.budget || 400;
    const maxChildren = limits.maxChildren || 80;
    if (depth > maxDepth || state.visited >= budget) return undefined;
    state.visited += 1;
    let response;
    try {
      response = await withTimeout(
        session.conn.send('Runtime.getProperties', { objectId, ownProperties: true }),
        PROP_TIMEOUT_MS,
        'Runtime.getProperties'
      );
    } catch {
      return undefined;
    }
    if (session.disposed) return undefined;
    const properties = response && Array.isArray(response.result) ? response.result : [];
    const object = {};
    let children = 0;
    for (const property of properties) {
      if (state.visited >= budget) break;
      if (!property || typeof property.name !== 'string') continue;
      if (!Object.prototype.hasOwnProperty.call(whitelist, property.name)) continue;
      if (property.enumerable === false) continue;
      const value = property.value;
      if (!value || typeof value !== 'object') {
        object[property.name] = value ? (value.value !== undefined ? value.value : null) : null;
        continue;
      }
      if (value.type === 'object' && value.objectId) {
        const childWhitelist = whitelist[property.name];
        if (!childWhitelist || typeof childWhitelist !== 'object' || value.className === 'Array') continue;
        children += 1;
        if (children > maxChildren) continue;
        const child = await this._readProperties(session, value.objectId, depth + 1, state, limits, childWhitelist);
        if (child !== undefined) object[property.name] = child;
        continue;
      }
      if (value.type === 'function' || value.type === 'symbol') continue;
      object[property.name] = value.value !== undefined ? value.value : null;
    }
    return object;
  }

  // ------------------------- 网络响应 -------------------------

  async _handleLoadingFinished(session, params) {
    if (!session || session.disposed || !session.conn) return;
    const requestId = params && params.requestId != null ? String(params.requestId) : '';
    if (!requestId) return;
    const entry = session.network.get(requestId);
    session.network.delete(requestId);
    if (!entry) return;
    if (!(entry.status > 0 && entry.status < 400)) return;
    if (/^(image|audio|video|font)\//i.test(entry.mimeType || '')) return;
    if (typeof params.encodedDataLength === 'number' && params.encodedDataLength > MAX_BODY_LENGTH) return;
    let response;
    try {
      response = await withTimeout(
        session.conn.send('Network.getResponseBody', { requestId }),
        BODY_FETCH_TIMEOUT_MS,
        'Network.getResponseBody'
      );
    } catch {
      return;
    }
    let text = response && typeof response.body === 'string' ? response.body : '';
    if (response && response.base64Encoded) {
      try { text = Buffer.from(text, 'base64').toString('utf8'); } catch { return; }
    }
    if (!text || text.length > MAX_BODY_LENGTH) return;
    await this._consumeBody(text, entry.url);
  }

  async _consumeBody(text, url) {
    if (/get_session_usage/i.test(url)) {
      const records = parseSessionUsageBody(text);
      if (records.length) this._recordSessionUsage(records);
      return;
    }
    const entitlement = parseEntitlementBody(text);
    if (entitlement) this._recordQuota(entitlement);
  }

  // ------------------------- 标题栏额度 DOM -------------------------

  async _pollCredits(session) {
    if (!session.ready || session.disposed || !session.conn || session.creditsInFlight) return;
    session.creditsInFlight = true;
    try {
      const expression = "(()=>{try{let el=document.querySelector('.icube-titlebar-cn-free-upgrade-label');if(!el){const tb=document.querySelector('.part.titlebar');if(tb&&tb.shadowRoot)el=tb.shadowRoot.querySelector('.icube-titlebar-cn-free-upgrade-label');}const btn=el&&el.closest?el.closest('button'):null;return JSON.stringify({text:el&&el.textContent?el.textContent.trim():'',aria:btn?(btn.getAttribute('aria-label')||''):''});}catch(e){return '';}})()";
      const result = await withTimeout(
        session.conn.send('Runtime.evaluate', { expression, returnByValue: true, silent: true }),
        COMMAND_TIMEOUT_MS,
        'Runtime.evaluate'
      );
      const raw = result && result.result && typeof result.result.value === 'string' ? result.result.value : '';
      if (!raw) return;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return; }
      const text = parsed && typeof parsed.text === 'string' ? parsed.text : '';
      const numeric = text.replace(/,/g, '').trim();
      if (/^\d+(\.\d+)?$/.test(numeric)) {
        const value = Number(numeric);
        if (Number.isFinite(value)) this._recordCredits({ remainingRounded: value, label: text, at: Date.now(), source: 'titlebar-dom' });
      }
    } catch {
      // ignore
    } finally {
      session.creditsInFlight = false;
    }
  }

  // ------------------------- 状态更新与持久化 -------------------------

  _recordSpeed(record) {
    const records = this.data.speedRecords;
    const now = record.at || Date.now();
    for (let i = records.length - 1; i >= 0 && i >= records.length - 30; i--) {
      const prev = records[i];
      if (!prev) continue;
      if (now - (prev.at || 0) > MAX_DEDUPE_WINDOW_MS) break;
      if (prev.sessionId === record.sessionId && prev.outputTokens === record.outputTokens
        && prev.inputTokens === record.inputTokens && prev.totalTokens === record.totalTokens) {
        let changed = false;
        for (const key of ['model', 'messageId', 'cacheReadTokens', 'reasoningTokens', 'credits', 'ttftMs', 'serverMs', 'decodeMs', 'firstSseMs']) {
          if ((prev[key] == null || prev[key] === 0) && record[key] != null && record[key] !== 0) {
            prev[key] = record[key];
            changed = true;
          }
        }
        if (changed) {
          recomputeSpeeds(prev);
          this._persistSoon();
        }
        return;
      }
    }
    const clean = { ...record };
    delete clean.timingPending;
    records.push(clean);
    // 裁剪旧记录 / 保持上限
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    const kept = records.filter((r) => r && (r.at || 0) >= cutoff).slice(-MAX_RECORDS);
    this.data.speedRecords = kept;
    logLine(`捕获用量：out=${record.outputTokens} in=${record.inputTokens} ttft=${record.ttftMs} decode=${record.decodeMs} tok/s=${record.tokPerSec}`);
    this._persistSoon();
  }

  _recordSessionUsage(records) {
    const list = this.data.sessionUsage || [];
    const sessions = new Set(records.map((r) => r.sessionId).filter(Boolean));
    let next = list;
    if (sessions.size > 0) {
      next = list.filter((r) => !sessions.has(r.sessionId));
    }
    for (const rec of records) {
      if (!(rec.inputTokens > 0 || rec.outputTokens > 0 || rec.cacheReadTokens > 0)) continue;
      const dup = next.some((r) => r.sessionId === rec.sessionId && r.model === rec.model
        && r.inputTokens === rec.inputTokens && r.outputTokens === rec.outputTokens && r.credits === rec.credits
        && rec.at - (r.at || 0) < 15000);
      if (!dup) next.push(rec);
    }
    next.sort((a, b) => (a.at || 0) - (b.at || 0));
    this.data.sessionUsage = next.slice(-MAX_SESSION_USAGE);
    this._persistSoon();
  }

  _recordQuota(quota) {
    this.data.quota = { ...quota, source: quota.source || 'network' };
    logLine(`捕获额度：remaining=${quota.remaining}/${quota.limit}`);
    this._persistSoon();
  }

  _recordCredits(credits) {
    const prev = this.data.credits;
    if (prev && prev.remainingRounded === credits.remainingRounded) {
      prev.at = credits.at;
      return;
    }
    this.data.credits = credits;
    logLine(`标题栏额度刷新：${credits.remainingRounded}`);
    this._persistSoon();
  }

  _writeDaemonState() {
    const prev = this.data.daemon || {};
    this.data.daemon = {
      ...prev,
      ...this.getStatus(),
      lastError: this.lastError
    };
    writeState(this.data);
  }

  _persistSoon() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (this.started) this._writeDaemonState();
    }, 250);
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref();
  }
}

export { logLine };
