// 在 Trae 渲染进程页面内安装轻量 fetch 钩子：
// 1. 捕获 get_session_usage / entitlement / ide_user_ent_usage 的响应（真实 token 用量与额度）
// 2. 捕获请求头里的 Cloud-IDE-JWT 与 API 域名，供 CLI 直接查询官方额度接口
// 采集结果保存在页面 localStorage，页面不刷新就一直保留，无需常驻后台进程。
import fs from 'node:fs';
import { discoverTargets, CdpConnection } from './cdp.mjs';

export const USAGE_KEY = '__token_meter_v1';
export const AUTH_KEY = '__token_meter_auth_v1';

const HOOK_SOURCE = `(() => {
  if (window.__tokenMeterHookInstalled) return 'already';
  const KEY = ${JSON.stringify(USAGE_KEY)};
  const AUTH_KEY = ${JSON.stringify(AUTH_KEY)};
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{"records":[]}'); } catch { return { records: [] }; } };
  const write = (state) => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} };
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const resp = await origFetch.apply(this, arguments);
    try {
      const hit = url.includes('get_session_usage') || url.includes('user_current_entitlement_list') || url.includes('ide_user_ent_usage');
      if (hit) {
        let headers;
        try { headers = new Headers((init && init.headers) || (input && input.headers) || {}); } catch (e) { headers = new Headers(); }
        const auth = headers.get('authorization') || headers.get('Authorization');
        if (auth) {
          try {
            const origin = new URL(url, location.href).origin;
            localStorage.setItem(AUTH_KEY, JSON.stringify({ token: auth.replace(/^Cloud-IDE-JWT\\s+/i, ''), base: origin, at: Date.now() }));
          } catch (e) {}
        }
        const clone = resp.clone();
        clone.text().then((text) => {
          try {
            const body = JSON.parse(text);
            const state = read();
            state.records = (state.records || []).concat({ at: Date.now(), url, body }).slice(-30);
            write(state);
          } catch (e) {}
        }).catch(() => {});
      }
    } catch (e) {}
    return resp;
  };
  window.__tokenMeterHookInstalled = true;
  return 'installed';
})()`;

const READ_EXPRESSION = `(() => {
  try {
    return JSON.stringify({
      installed: Boolean(window.__tokenMeterHookInstalled),
      auth: localStorage.getItem(${JSON.stringify(AUTH_KEY)}) || '',
      records: localStorage.getItem(${JSON.stringify(USAGE_KEY)}) || ''
    });
  } catch (e) { return ''; }
})()`;

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function isCandidatePage(target) {
  if (!target || target.type !== 'page') return false;
  const url = target.url || '';
  if (/^devtools:|^chrome-extension:/i.test(url)) return false;
  return /workbench|solo|trae|vscode-file/i.test(url) || !url;
}

function parseJsonSafe(text) {
  if (typeof text !== 'string' || !text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * 连接 Trae 页面：确保 fetch 钩子已安装并读回已采集的数据。
 * 返回 { reachable, pageCount, auth, records, error }
 */
export async function inspectPageUsage(port, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1200;
  let discovered;
  try {
    discovered = await discoverTargets({ port, timeoutMs });
  } catch (err) {
    return { reachable: false, pageCount: 0, auth: null, records: [], error: errorMessage(err) };
  }
  const pages = (discovered.targets || []).filter(isCandidatePage);
  if (!pages.length) return { reachable: true, pageCount: 0, auth: null, records: [], error: '' };

  let auth = null;
  const records = [];
  let pageCount = 0;
  for (const target of pages) {
    const conn = new CdpConnection(target.webSocketDebuggerUrl);
    try {
      await conn.connect({ timeoutMs });
      pageCount += 1;
      await conn.send('Runtime.evaluate', { expression: HOOK_SOURCE, returnByValue: true });
      const result = await conn.send('Runtime.evaluate', { expression: READ_EXPRESSION, returnByValue: true });
      const raw = result && result.result && typeof result.result.value === 'string' ? result.result.value : '';
      const parsed = parseJsonSafe(raw);
      if (!parsed) continue;
      const pageAuth = parseJsonSafe(parsed.auth);
      if (pageAuth && typeof pageAuth.token === 'string' && pageAuth.token && (!auth || (pageAuth.at || 0) >= (auth.at || 0))) {
        auth = pageAuth;
      }
      const usage = parseJsonSafe(parsed.records);
      if (usage && Array.isArray(usage.records)) {
        for (const rec of usage.records) {
          if (rec && typeof rec === 'object' && rec.body) records.push(rec);
        }
      }
    } catch {
      // 单个页面失败不影响其他页面
    } finally {
      conn.close();
    }
  }
  records.sort((a, b) => (a.at || 0) - (b.at || 0));
  // 去重（相同时间与 url）
  const seen = new Set();
  const unique = [];
  for (const rec of records) {
    const key = `${rec.at}|${rec.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(rec);
  }
  return { reachable: true, pageCount, auth, records: unique.slice(-40), error: '' };
}

let widgetClientSource = '';
function getWidgetClientSource() {
  if (!widgetClientSource) {
    widgetClientSource = fs.readFileSync(new URL('./widget-client.js', import.meta.url), 'utf8');
  }
  return widgetClientSource;
}

/** 把快照推送到 Trae Agent 窗口页面内的悬浮 widget（含安装） */
export async function pushWidgetSnapshot(port, payload, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1200;
  let discovered;
  try {
    discovered = await discoverTargets({ port, timeoutMs });
  } catch {
    return { ok: false, pages: 0 };
  }
  const pages = (discovered.targets || []).filter(isCandidatePage).filter((t) => !/\/workbench\/workbench\.html/i.test(t.url || ''));
  if (!pages.length) return { ok: false, pages: 0 };
  let expression;
  try {
    expression = `(${getWidgetClientSource()})(${JSON.stringify(payload)})`;
  } catch {
    return { ok: false, pages: 0 };
  }
  let count = 0;
  for (const target of pages) {
    const conn = new CdpConnection(target.webSocketDebuggerUrl);
    try {
      await conn.connect({ timeoutMs });
      await conn.send('Runtime.evaluate', { expression, returnByValue: true });
      count += 1;
    } catch {
      // 单个页面失败不影响其他页面
    } finally {
      conn.close();
    }
  }
  return { ok: count > 0, pages: count };
}
