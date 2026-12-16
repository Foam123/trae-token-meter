import { CdpConnection, discoverTargets } from './cdp.mjs';

const API_ORIGIN = 'https://api.trae.cn';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TIMEOUT_MS = 6000;

function cleanSecret(value) {
  if (typeof value !== 'string') return '';
  let raw = value.trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) raw = raw.slice(1, -1).trim();
  return /[\r\n]/.test(raw) ? '' : raw;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const cleaned = cleanSecret(value);
    if (cleaned) return cleaned;
  }
  return '';
}

export function resolveCredentials(config = {}, env = process.env) {
  const cookie = firstNonEmpty(config.cookie, config.traeCookie, env.TOKEN_MONITOR_TRAE_COOKIE, env.TRAE_COOKIE)
    .replace(/^cookie\s*:\s*/i, '');
  const accessToken = firstNonEmpty(config.accessToken, config.traeAccessToken, env.TOKEN_MONITOR_TRAE_ACCESS_TOKEN, env.TRAE_ACCESS_TOKEN)
    .replace(/^authorization\s*:\s*/i, '')
    .replace(/^cloud-ide-jwt\s+/i, '');
  const deviceId = firstNonEmpty(config.deviceId, config.traeDeviceId, env.TOKEN_MONITOR_TRAE_DEVICE_ID, env.TRAE_DEVICE_ID);
  return { cookie, accessToken, deviceId };
}

async function fetchJson(url, init, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, redirect: 'error' });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { response, body };
  } finally {
    clearTimeout(timer);
  }
}

function quotaError(message, status) {
  const err = new Error(message);
  err.quotaStatus = status;
  return err;
}

function finiteNonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function buildQuota(g, source, sourceDetail) {
  const used = g.used;
  const limit = g.limit;
  const usedPercent = limit > 0 ? Math.min(100, (used / limit) * 100) : null;
  return {
    status: 'ok',
    source,
    sourceDetail,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    usedPercent,
    remainingPercent: usedPercent == null ? null : 100 - usedPercent,
    updatedAt: new Date().toISOString()
  };
}

/** 通过 Trae CN 网页会话 Cookie 精确查询额度（token-monitor 同款路线） */
export async function fetchWebQuota(cookie) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Cookie: cookie,
    Origin: 'https://www.trae.cn',
    Referer: 'https://www.trae.cn/',
    'User-Agent': USER_AGENT
  };
  const post = async (pathname, body, extra = {}) => {
    let result;
    try {
      result = await fetchJson(`${API_ORIGIN}${pathname}`, {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: JSON.stringify(body),
        credentials: 'omit'
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw quotaError('请求超时', 'timeout');
      throw quotaError(err.message || '网络请求失败', 'unavailable');
    }
    const { response, body: payload } = result;
    if (!response.ok || payload?.code === 1001) {
      const status = [401, 403].includes(response.status) || payload?.code === 1001
        ? 'unauthorized'
        : response.status === 429 ? 'rate_limited' : 'unavailable';
      throw quotaError(`官方接口返回 ${response.status}${payload?.code ? ` (code ${payload.code})` : ''}`, status);
    }
    return payload;
  };

  const tokenPayload = await post('/cloudide/api/v3/common/GetUserToken', {});
  const token = cleanSecret(tokenPayload?.Result?.Token || tokenPayload?.result?.token);
  if (!token) throw quotaError('Cookie 换取 Token 失败', 'unauthorized');

  const payload = await post(
    '/trae/api/v2/pay/user_current_entitlement_list',
    { require_usage: true, full_data: true },
    { Authorization: `Cloud-IDE-JWT ${token}` }
  );
  const limit = finiteNonNegative(payload?.usage_summary?.total_amount);
  const used = finiteNonNegative(payload?.usage_summary?.consumed_amount);
  if (payload?.is_credits_billing !== true || limit == null || used == null) {
    throw quotaError('响应中没有可用的 credits 用量汇总', 'unavailable');
  }
  return buildQuota({ used, limit }, 'web', 'managed');
}

/** 旧版 IDE Token 路线（部分新客户端会 401，仅作可选兜底） */
export async function fetchLegacyQuota(accessToken, deviceId) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Cloud-IDE-JWT ${accessToken}`,
    'X-User-Region': 'CN',
    'User-Agent': USER_AGENT,
    ...(deviceId ? { 'X-Device-Id': deviceId } : {})
  };
  let result;
  try {
    result = await fetchJson(`${API_ORIGIN}/trae/api/v2/pay/ide_user_ent_usage`, {
      method: 'POST',
      headers,
      body: '{}',
      credentials: 'omit'
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw quotaError('请求超时', 'timeout');
    throw quotaError(err.message || '网络请求失败', 'unavailable');
  }
  const { response, body } = result;
  if (!response.ok) {
    const status = [401, 403].includes(response.status) ? 'unauthorized' : response.status === 429 ? 'rate_limited' : 'unavailable';
    throw quotaError(`官方接口返回 ${response.status}`, status);
  }
  const packs = Array.isArray(body?.user_entitlement_pack_list)
    ? body.user_entitlement_pack_list
    : Array.isArray(body?.userEntitlementPackList)
      ? body.userEntitlementPackList
      : null;
  let limit = 0;
  let used = 0;
  let count = 0;
  if (packs) {
    for (const pack of packs) {
      const quota = pack?.entitlement_base_info?.quota ?? pack?.entitlementBaseInfo?.quota;
      const packLimit = finiteNonNegative(quota?.credits_limit ?? quota?.creditsLimit);
      const packUsedRaw = pack?.usage?.credits_amount ?? pack?.usage?.creditsAmount;
      const packUsed = finiteNonNegative(packUsedRaw);
      if (packLimit == null) {
        if (quota && packUsed == null) continue;
        throw quotaError('credits 响应包含无法解析的 entitlement pack', 'unavailable');
      }
      const consumed = packUsed == null ? 0 : packUsed;
      if (packLimit === 0 && consumed === 0) continue;
      count += 1;
      limit += packLimit;
      used += consumed;
    }
  } else if (body?.usage_summary) {
    const l = finiteNonNegative(body.usage_summary.total_amount);
    const u = finiteNonNegative(body.usage_summary.consumed_amount);
    if (l != null && u != null) {
      limit = l;
      used = u;
      count = 1;
    }
  }
  if (count === 0) throw quotaError('credits 响应中没有可用的 entitlement pack', 'unavailable');
  return buildQuota({ used, limit }, 'api', 'ide');
}

/** 从 Trae 浏览器级 CDP 的 Cookie 罐里尝试读取 trae.cn 网页会话 Cookie */
export async function getCdpCookieHeader(port) {
  let version;
  try {
    const discovered = await discoverTargets({ port, timeoutMs: 900 });
    version = discovered.version;
  } catch {
    return '';
  }
  const wsUrl = version && typeof version.webSocketDebuggerUrl === 'string' ? version.webSocketDebuggerUrl : '';
  if (!wsUrl) return '';
  const conn = new CdpConnection(wsUrl);
  try {
    await conn.connect({ timeoutMs: 1500 });
    const result = await Promise.race([
      conn.send('Storage.getCookies', {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500))
    ]);
    const cookies = Array.isArray(result?.cookies) ? result.cookies : [];
    const nowSec = Date.now() / 1000;
    const relevant = cookies.filter((c) => {
      const domain = String(c.domain || '').replace(/^\./, '');
      if (!(domain === 'trae.cn' || domain.endsWith('.trae.cn'))) return false;
      if (typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec) return false;
      return Boolean(c.name);
    });
    if (!relevant.length) return '';
    return relevant.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  } finally {
    conn.close();
  }
}

/**
 * 查询额度：手动 Cookie → CDP Cookie → 旧版 IDE Token。
 * 返回 { status, source, ... }，不抛异常。
 */
export async function getQuota({ config = {}, port = 9222, allowCdpCookies = true } = {}) {
  const creds = resolveCredentials(config);
  const errors = [];

  const tryWeb = async (cookie, detail) => {
    try {
      return await fetchWebQuota(cookie);
    } catch (err) {
      errors.push({ source: detail, status: err.quotaStatus || 'unavailable', message: err.message });
      return null;
    }
  };

  if (creds.cookie) {
    const direct = await tryWeb(creds.cookie, 'cookie');
    if (direct) return direct;
  } else if (allowCdpCookies && port) {
    const cdpCookie = await getCdpCookieHeader(port);
    if (cdpCookie) {
      const viaCdp = await tryWeb(cdpCookie, 'cdp-cookie');
      if (viaCdp) return viaCdp;
    }
  }

  if (creds.accessToken) {
    try {
      return await fetchLegacyQuota(creds.accessToken, creds.deviceId);
    } catch (err) {
      errors.push({ source: 'legacy-token', status: err.quotaStatus || 'unavailable', message: err.message });
    }
  }

  if (!creds.cookie && !creds.accessToken) {
    return { status: 'not_configured', errors };
  }
  const primary = errors.find((e) => e.source === 'cookie' || e.source === 'cdp-cookie') || errors[0];
  return { status: primary?.status || 'unavailable', error: primary?.message || '', errors };
}

function parseEntitlementPayload(body) {
  if (!body || typeof body !== 'object') return null;
  const summary = body.usage_summary;
  if (body.is_credits_billing === true && summary) {
    const limit = finiteNonNegative(summary.total_amount);
    const used = finiteNonNegative(summary.consumed_amount);
    if (limit != null && used != null) return { used, limit };
  }
  const packs = Array.isArray(body.user_entitlement_pack_list) ? body.user_entitlement_pack_list : null;
  if (packs) {
    let limit = 0;
    let used = 0;
    let count = 0;
    for (const pack of packs) {
      const quota = pack && pack.entitlement_base_info ? pack.entitlement_base_info.quota : null;
      const packLimit = finiteNonNegative(quota && quota.credits_limit);
      const packUsed = finiteNonNegative(pack && pack.usage ? pack.usage.credits_amount : 0) || 0;
      if (packLimit == null) continue;
      if (packLimit === 0 && packUsed === 0) continue;
      limit += packLimit;
      used += packUsed;
      count += 1;
    }
    if (count > 0) return { used, limit };
  }
  return null;
}

/** 用渲染进程里捕获到的真实 userInfo.token（Cloud-IDE-JWT）查询额度 */
export async function fetchQuotaWithToken(token) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Cloud-IDE-JWT ${token}`,
    'X-User-Region': 'CN',
    'User-Agent': USER_AGENT
  };
  const attempts = [
    { url: `${API_ORIGIN}/trae/api/v1/pay/ide_user_ent_usage`, body: { require_usage: true, req_source: 1 } },
    { url: `${API_ORIGIN}/trae/api/v2/pay/ide_user_ent_usage`, body: { require_usage: true, req_source: 1 } },
    { url: `${API_ORIGIN}/trae/api/v2/pay/user_current_entitlement_list`, body: { require_usage: true, full_data: true } }
  ];
  let lastError = quotaError('额度查询失败', 'unavailable');
  for (const attempt of attempts) {
    let result;
    try {
      result = await fetchJson(attempt.url, { method: 'POST', headers, body: JSON.stringify(attempt.body), credentials: 'omit' });
    } catch (err) {
      if (err && err.name === 'AbortError') lastError = quotaError('请求超时', 'timeout');
      else lastError = quotaError(err.message || '网络请求失败', 'unavailable');
      continue;
    }
    const { response, body } = result;
    if (!response.ok || body?.code === 1001) {
      const status = [401, 403].includes(response.status) || body?.code === 1001
        ? 'unauthorized'
        : response.status === 429 ? 'rate_limited' : 'unavailable';
      lastError = quotaError(`官方接口返回 ${response.status}${body?.code ? ` (code ${body.code})` : ''}`, status);
      continue;
    }
    const parsed = parseEntitlementPayload(body);
    if (parsed) return buildQuota(parsed, 'api', 'ide-token');
  }
  throw lastError;
}
