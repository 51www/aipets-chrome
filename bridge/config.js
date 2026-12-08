import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_CONFIG = {
  port: 8766,
  token: ''
};

function getConfigPath() {
  return process.env.AIPETS_CONFIG_PATH || path.join(os.homedir(), '.aipets', 'config.json');
}

function getLogPath() {
  const configPath = getConfigPath();
  return path.join(path.dirname(configPath), 'bridge.log');
}

function generateToken() {
  return `plp_${crypto.randomBytes(24).toString('base64url')}`;
}

function normalizeConfig(input = {}) {
  const port = Number(input.port ?? DEFAULT_CONFIG.port);
  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_CONFIG.port,
    token: typeof input.token === 'string' && input.token.trim() ? input.token.trim() : generateToken()
  };
}

export function readConfig() {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) {
    return normalizeConfig(DEFAULT_CONFIG);
  }

  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  } catch {
    return normalizeConfig(DEFAULT_CONFIG);
  }
}

export function writeConfig(input) {
  const configPath = getConfigPath();
  const config = normalizeConfig(input);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
  }
  return config;
}

export function ensureConfig() {
  const configPath = getConfigPath();
  if (fs.existsSync(configPath)) {
    return readConfig();
  }
  return writeConfig(readConfig());
}

export function getConfigMeta() {
  return {
    configPath: getConfigPath(),
    logPath: getLogPath()
  };
}

export function log(message) {
  const logPath = getLogPath();
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
  }
}
