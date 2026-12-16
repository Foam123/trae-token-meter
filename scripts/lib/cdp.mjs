// 最小 CDP（Chrome DevTools Protocol）客户端与目标发现。
// 运行环境只依赖全局 WebSocket / fetch（Node 22+ 内置），零第三方依赖。
// 实现参考了开源项目 shaoeric/trae-token-usage（MIT）与 Moonaone/trae-usage-chart 的 CDP 用法。

const CONNECT_TIMEOUT_MS = 5000;
const DISCOVER_TIMEOUT_MS = 1500;

function toError(value, fallback) {
  if (value instanceof Error) return value;
  return new Error(typeof value === 'string' && value ? value : fallback);
}

function extractMessageData(event) {
  if (typeof event === 'string') return event;
  if (event && typeof event === 'object' && 'data' in event) {
    const data = event.data;
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    if (Buffer.isBuffer(data)) return data.toString('utf8');
  }
  return null;
}

export class CdpConnection {
  constructor(wsUrl) {
    if (typeof wsUrl !== 'string' || !wsUrl) throw new TypeError('CdpConnection 需要合法的 webSocketDebuggerUrl');
    this.wsUrl = wsUrl;
    this._ws = null;
    this._nextId = 1;
    this._pending = new Map();
    this._listeners = new Map();
    this._connected = false;
    this._closed = false;
    this._connectPromise = null;
  }

  get connected() {
    return this._connected;
  }

  async connect(options = {}) {
    if (this._closed) throw new Error('CDP 连接已关闭');
    if (this._connected) return this;
    if (this._connectPromise) return this._connectPromise;

    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : CONNECT_TIMEOUT_MS;
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') {
      throw new Error('当前 Node 不支持全局 WebSocket（需要 Node 22+）');
    }

    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };
      let socket;
      try {
        socket = new WS(this.wsUrl);
      } catch (err) {
        finish(reject, toError(err, `无法创建 WebSocket：${this.wsUrl}`));
        return;
      }
      this._ws = socket;
      timer = setTimeout(() => {
        finish(reject, new Error(`CDP 连接超时（${timeoutMs}ms）`));
        try { socket.close(); } catch { /* ignore */ }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      socket.addEventListener('open', () => {
        this._connected = true;
        finish(resolve, this);
      });
      socket.addEventListener('message', (event) => {
        try {
          this._handleMessage(event);
        } catch (err) {
          this._emit('error', toError(err, 'CDP 消息处理失败'));
        }
      });
      socket.addEventListener('error', (event) => {
        const err = event && event.error instanceof Error ? event.error : new Error('CDP WebSocket 连接错误');
        if (!settled) finish(reject, err);
        this._emit('error', err);
      });
      socket.addEventListener('close', () => {
        this._connected = false;
        this._closed = true;
        this._failPending(new Error('CDP 连接已关闭'));
        this._emit('close', {});
        if (!settled) finish(reject, new Error('CDP 连接在建立完成前被关闭'));
      });
    });

    try {
      return await this._connectPromise;
    } finally {
      this._connectPromise = null;
    }
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this._closed) return reject(new Error('CDP 连接已关闭'));
      const socket = this._ws;
      if (!socket || !this._connected) return reject(new Error(`CDP 尚未连接，无法发送 ${method}`));
      const id = this._nextId++;
      this._pending.set(id, { resolve, reject, method });
      try {
        socket.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (err) {
        this._pending.delete(id);
        reject(toError(err, `发送 CDP 命令失败：${method}`));
      }
    });
  }

  on(event, callback) {
    if (typeof event !== 'string' || typeof callback !== 'function') return this;
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(callback);
    return this;
  }

  off(event, callback) {
    const set = this._listeners.get(event);
    if (!set) return this;
    if (typeof callback === 'function') set.delete(callback);
    else set.clear();
    return this;
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._connected = false;
    const socket = this._ws;
    this._ws = null;
    this._failPending(new Error('CDP 连接已关闭'));
    if (socket) {
      try { socket.close(); } catch { /* ignore */ }
    }
  }

  _handleMessage(event) {
    const text = extractMessageData(event);
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (typeof message.id === 'number' && this._pending.has(message.id)) {
      const pending = this._pending.get(message.id);
      this._pending.delete(message.id);
      if (message.error) {
        const err = new Error(message.error.message || `CDP 命令失败：${pending.method}`);
        err.method = pending.method;
        err.code = message.error.code;
        pending.reject(err);
      } else {
        pending.resolve(message.result === undefined ? {} : message.result);
      }
      return;
    }
    if (typeof message.method === 'string') {
      const params = message.params && typeof message.params === 'object' ? message.params : {};
      this._emit(message.method, params);
    }
  }

  _failPending(err) {
    if (this._pending.size === 0) return;
    for (const item of this._pending.values()) {
      try { item.reject(err); } catch { /* ignore */ }
    }
    this._pending.clear();
  }

  _emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const callback of [...set]) {
      try {
        callback(payload);
      } catch {
        // 单个监听器异常隔离
      }
    }
  }
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverTargets(options = {}) {
  const host = typeof options.host === 'string' && options.host ? options.host : '127.0.0.1';
  const port = Number(options.port);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) throw new TypeError('discoverTargets 需要合法 port');
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DISCOVER_TIMEOUT_MS;
  const base = `http://${host}:${Math.trunc(port)}`;
  const version = await fetchJson(`${base}/json/version`, timeoutMs);
  const list = await fetchJson(`${base}/json/list`, timeoutMs);
  const targets = [];
  if (Array.isArray(list)) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.webSocketDebuggerUrl !== 'string' || !item.webSocketDebuggerUrl) continue;
      targets.push({
        id: item.id != null ? String(item.id) : '',
        type: typeof item.type === 'string' ? item.type : 'unknown',
        title: typeof item.title === 'string' ? item.title : '',
        url: typeof item.url === 'string' ? item.url : '',
        webSocketDebuggerUrl: item.webSocketDebuggerUrl
      });
    }
  }
  return { version: version && typeof version === 'object' ? version : null, targets };
}

export async function probeCdp(port, timeoutMs = 800) {
  try {
    const res = await fetchJson(`http://127.0.0.1:${Math.trunc(port)}/json/version`, timeoutMs);
    return Boolean(res && typeof res === 'object');
  } catch {
    return false;
  }
}
