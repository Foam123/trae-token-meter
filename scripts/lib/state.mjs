import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const TRAE_DIR = path.join(os.homedir(), '.trae-cn');
export const CONFIG_PATH = path.join(TRAE_DIR, 'token-meter.json');
export const STATE_PATH = path.join(TRAE_DIR, 'token-meter-state.json');
export const DAEMON_LOG_PATH = path.join(TRAE_DIR, 'token-meter-daemon.log');
export const ARGV_PATH = path.join(TRAE_DIR, 'argv.json');
export const PLUGINS_DIR = path.join(TRAE_DIR, 'plugins');
export const REGISTRY = 'trae-user-upload';
export const PLUGIN_NAME = 'token-meter';
export const PLUGIN_VERSION = '0.1.0';
export const DAEMON_VERSION = '0.1.0';
export const APP_DATA_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'Trae CN'
);

export function defaultState() {
  return {
    version: 1,
    daemon: null,
    credits: null,
    quota: null,
    speedRecords: [],
    sessionUsage: []
  };
}

export function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return defaultState();
    const base = defaultState();
    return {
      ...base,
      ...parsed,
      speedRecords: Array.isArray(parsed.speedRecords) ? parsed.speedRecords : [],
      sessionUsage: Array.isArray(parsed.sessionUsage) ? parsed.sessionUsage : []
    };
  } catch {
    return defaultState();
  }
}

export function writeState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const tmp = `${STATE_PATH}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_PATH);
  } catch {
    // 状态文件写入失败不应影响采集主流程
  }
}

export function updateState(mutator) {
  const state = readState();
  const next = mutator(state) || state;
  writeState(next);
  return next;
}

export function loadConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
}

export function isPidAlive(pid) {
  if (!Number.isFinite(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function readCdpPort() {
  const envPort = Number(process.env.TRAE_CDP_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) return envPort;
  try {
    const text = fs.readFileSync(ARGV_PATH, 'utf8');
    const match = text.match(/"remote-debugging-port"\s*:\s*"?(\d+)"?/);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    }
  } catch {
    // ignore
  }
  return 9222;
}
