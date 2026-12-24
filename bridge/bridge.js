import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureConfig, getConfigMeta, log, readConfig, writeConfig } from './config.js';
import { normalizeEvent } from './event.js';
import { createNativeMessaging } from './native-messaging.js';

const VERSION = '0.1.0';
const MAX_BODY_BYTES = 64 * 1024;
const EVENT_QUEUE_LIMIT = 20;

let config = ensureConfig();
let server = null;
let connected = false;
let pendingServerError = '';
let overlayProcess = null;
let overlayStartedAt = 0;
let overlayClosing = false;
let lastPetState = 'idle';
let lastPetLabel = '';
let lastPetProgress = null;
let lastPetProp = '';
let lastPetActivity = '';
let lastHud = null;
let staleTimer = null;
// 静默兜底：Agent 忘了收尾时，running/thinking 静默太久自动回 idle，避免宠物永远在“干活”
const STALE_IDLE_MS = Number(process.env.AIPETS_STALE_MS) || 3 * 60 * 1000;
const BUSY_STATES = new Set(['thinking', 'running']);

// 客户端可能用 "Pet config" / "pet-config" 之类写法，统一归一化到内部协议
const NATIVE_TYPE_ALIASES = new Map([
  ['hello', 'HELLO'],
  ['ping', 'PING'],
  ['getconfig', 'GET_CONFIG'],
  ['setconfig', 'SET_CONFIG'],
  ['openpet', 'OPEN_PET'],
  ['closepet', 'CLOSE_PET'],
  ['petstate', 'PET_STATE'],
  ['petconfig', 'PET_CONFIG'],
  ['stop', 'STOP']
]);

function normalizeNativeType(type) {
  const key = String(type || '').trim().toLowerCase().replace(/[\s._-]+/g, '');
  return NATIVE_TYPE_ALIASES.get(key) || type;
}

function armStaleWatchdog(state) {
  if (staleTimer) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
  if (!BUSY_STATES.has(state)) return;
  staleTimer = setTimeout(() => {
    staleTimer = null;
    if (!BUSY_STATES.has(lastPetState)) return;
    log(`宠物状态静默超过 ${Math.round(STALE_IDLE_MS / 1000)}s，自动回落 idle`);
    lastPetState = 'idle';
    sendOverlay({ type: 'state', state: 'idle', label: '' });
  }, STALE_IDLE_MS);
  staleTimer.unref?.();
}
const eventQueue = [];

/* 交互确认卡片：CodeBuddy 在卡片弹出时不发任何 Hook，点击确认后才补一个 PreToolUse，
   所以只靠 Hook 永远只能「点完才变待确认」。这里改盯会话转录：
   模型一发出交互工具调用（卡片出现）就报 waiting，结果写回（用户点完）报 running。 */
const INTERACTIVE_TOOL_NAMES = new Set(['askuserquestion', 'ask_followup_question', 'exitplanmode']);
const TRANSCRIPT_POLL_MS = 400;
const transcript = { path: '', listener: null, offset: 0, remainder: '', pending: new Set() };

function stopTranscriptWatch() {
  if (transcript.path && transcript.listener) {
    fs.unwatchFile(transcript.path, transcript.listener);
  }
  transcript.path = '';
  transcript.listener = null;
}

function watchTranscript(filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  let resolved;
  try {
    resolved = path.resolve(filePath);
  } catch {
    return;
  }
  if (resolved === transcript.path) return;
  stopTranscriptWatch();
  transcript.path = resolved;
  transcript.remainder = '';
  transcript.pending.clear();
  // 只关心新写入的行，历史记录直接跳过
  try {
    transcript.offset = fs.statSync(resolved).size;
  } catch {
    transcript.offset = 0;
  }
  transcript.listener = () => readTranscript();
  fs.watchFile(resolved, { interval: TRANSCRIPT_POLL_MS }, transcript.listener);
  log(`开始监视会话转录：${resolved}`);
}

function readTranscript() {
  if (!transcript.path) return;
  let stat;
  try {
    stat = fs.statSync(transcript.path);
  } catch {
    return;
  }
  if (stat.size < transcript.offset) {
    // 转录被压缩或重写，丢掉偏移，避免把历史当成新事件
    transcript.offset = stat.size;
    transcript.remainder = '';
    return;
  }
  if (stat.size === transcript.offset) return;
  let chunk;
  try {
    const length = stat.size - transcript.offset;
    const buffer = Buffer.allocUnsafe(length);
    const fd = fs.openSync(transcript.path, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, transcript.offset);
    } finally {
      fs.closeSync(fd);
    }
    chunk = buffer.toString('utf8');
  } catch {
    return;
  }
  transcript.offset = stat.size;
  const lines = (transcript.remainder + chunk).split('\n');
  transcript.remainder = lines.pop() || '';
  lines.forEach(handleTranscriptLine);
}

function handleTranscriptLine(line) {
  const text = String(line || '').trim();
  if (!text) return;
  let entry;
  try {
    entry = JSON.parse(text);
  } catch {
    return;
  }
  if (!entry || typeof entry !== 'object') return;

  if (entry.type === 'function_call') {
    const name = String(entry.name || '');
    if (!INTERACTIVE_TOOL_NAMES.has(name.toLowerCase())) return;
    if (entry.callId) transcript.pending.add(entry.callId);
    log(`确认卡片已弹出：${name}`);
    setPetState('waiting', '等你确认', { activity: 'permission' });
    return;
  }

  if (entry.type === 'function_call_result') {
    if (!entry.callId || !transcript.pending.has(entry.callId)) return;
    transcript.pending.delete(entry.callId);
    log(`确认卡片已处理：${entry.name || entry.callId}`);
    setPetState('running', '已收到确认');
  }
}

function setPetState(state, label, extras = {}) {
  lastPetState = state;
  lastPetLabel = label || '';
  // 进度只在思考/执行时有效，收尾状态一律清掉，免得环停在半路
  if (BUSY_STATES.has(state) && Number.isFinite(extras.progress)) {
    lastPetProgress = Math.min(1, Math.max(0, Number(extras.progress)));
  } else {
    lastPetProgress = null;
  }
  lastPetProp = typeof extras.prop === 'string' ? extras.prop : lastPetProp;
  lastPetActivity = typeof extras.activity === 'string' ? extras.activity.slice(0, 16) : '';
  sendOverlay({
    type: 'state',
    state,
    label: lastPetLabel,
    progress: lastPetProgress,
    prop: lastPetProp,
    activity: lastPetActivity
  });
}

const nativeHostMode = process.argv.some((arg) => arg.startsWith('chrome-extension://'));
// Windows 下 Electron 悬浮窗读不到父进程的 stdin，状态通过这个小文件传递
const OVERLAY_STATE_FILE = path.join(os.homedir(), '.aipets', 'overlay-state.json');
const OVERLAY_ALIVE_FILE = path.join(os.homedir(), '.aipets', 'overlay-alive.json');
// 悬浮宠物外观（尺寸/动效强度），由扩展推送，悬浮窗启动时读取
const OVERLAY_CONFIG_FILE = path.join(os.homedir(), '.aipets', 'overlay-config.json');
// 工具 HUD（番茄倒计时 / 远眺提示）：扩展推给桥，桥再转给悬浮窗；Windows 侧轮询这个文件
const OVERLAY_HUD_FILE = path.join(os.homedir(), '.aipets', 'overlay-hud.json');
lastHud = readHudFile();
const nativeMessaging = nativeHostMode
  ? createNativeMessaging({
    onMessage: handleNativeMessage,
    onDisconnect: () => {
      connected = false;
      log('Chrome 扩展连接已断开，准备退出本机桥');
      setTimeout(shutdown, 200);
    }
  })
  : { send: () => false };

function configMessage() {
  return {
    type: 'CONFIG',
    version: VERSION,
    config: {
      token: config.token,
      port: config.port,
      configPath: getConfigMeta().configPath
    }
  };
}

function sendToExtension(message) {
  if (!connected) return false;
  try {
    nativeMessaging.send(message);
    return true;
  } catch (error) {
    connected = false;
    log(`发送消息失败：${error.message}`);
    return false;
  }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getOverlayCommand() {
  const exeName = process.platform === 'win32' ? 'AIPetsOverlay.exe' : 'AIPetsOverlay';
  const deployed = path.join(os.homedir(), '.aipets', 'runtime', 'overlay', exeName);
  if (fs.existsSync(deployed)) return { command: deployed, args: [] };

  // 开发态：macOS 用 Electron 壳，Windows 用 electron.exe（安装脚本会把仓库路径写进 dev-repo.json）
  const devElectron = process.platform === 'darwin'
    ? ['node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron']
    : process.platform === 'win32'
      ? ['node_modules', 'electron', 'dist', 'electron.exe']
      : null;

  if (devElectron) {
    const candidates = [ROOT];
    try {
      const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'overlay', 'dev-repo.json'), 'utf8'));
      if (dev?.repo) candidates.push(dev.repo);
    } catch {
    }
    for (const base of candidates) {
      const electron = path.join(base, ...devElectron);
      const appDir = path.join(base, 'overlay', 'win');
      if (fs.existsSync(electron) && fs.existsSync(appDir)) {
        return { command: electron, args: [appDir] };
      }
    }
  }

  return { command: deployed, args: [] };
}

function readHudFile() {
  try {
    const data = JSON.parse(fs.readFileSync(OVERLAY_HUD_FILE, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function writeHudFile(hud) {
  const text = JSON.stringify(hud || {});
  const tmp = `${OVERLAY_HUD_FILE}.tmp`;
  try {
    fs.mkdirSync(path.dirname(OVERLAY_HUD_FILE), { recursive: true });
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, OVERLAY_HUD_FILE);
    } catch {
      fs.writeFileSync(OVERLAY_HUD_FILE, text, 'utf8');
    }
  } catch (error) {
    log(`写入工具 HUD 失败：${error.message}`);
  }
}

function writeOverlayState(state, label, progress = null, prop = '', activity = '') {
  const payload = { state, ts: Date.now() };
  if (label) payload.label = String(label).slice(0, 12);
  if (Number.isFinite(progress)) payload.progress = Math.min(1, Math.max(0, progress));
  if (prop) payload.prop = String(prop).slice(0, 12);
  if (activity) payload.activity = String(activity).slice(0, 16);
  const text = JSON.stringify(payload);
  const tmp = `${OVERLAY_STATE_FILE}.tmp`;
  try {
    fs.mkdirSync(path.dirname(OVERLAY_STATE_FILE), { recursive: true });
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, OVERLAY_STATE_FILE);
      return;
    } catch (error) {
      // Windows 上目标文件被杀软或其他进程瞬时占用时 rename 会抛 EPERM，
      // 直接覆盖写即可：悬浮窗按 150ms 轮询，读到半截 JSON 会自动忽略。
      fs.writeFileSync(OVERLAY_STATE_FILE, text, 'utf8');
      log(`重命名状态文件失败，已改为直接写入：${error.message}`);
    }
  } catch (error) {
    log(`写入悬浮宠物状态失败：${error.message}`);
  }
}

// 尺寸：百分比连续值，100 = 一期大小，最大 300；兼容旧的三档字符串
const LEGACY_PET_SIZES = { small: 100, medium: 115, large: 130 };

function normalizePetSize(value) {
  const legacy = LEGACY_PET_SIZES[String(value)];
  const numeric = Number(legacy ?? value);
  if (!Number.isFinite(numeric)) return 100;
  return Math.min(300, Math.max(100, Math.round(numeric / 5) * 5));
}

const PET_SKINS = new Set(['default', 'knight']);

function normalizeOverlayConfig(input = {}) {
  return {
    petSize: normalizePetSize(input.petSize),
    petMotion: ['quiet', 'normal', 'lively'].includes(input.petMotion) ? input.petMotion : 'normal',
    petSkin: PET_SKINS.has(input.petSkin) ? input.petSkin : 'default'
  };
}

function readOverlayConfig() {
  try {
    return normalizeOverlayConfig(JSON.parse(fs.readFileSync(OVERLAY_CONFIG_FILE, 'utf8')));
  } catch {
    return normalizeOverlayConfig({});
  }
}

function writeOverlayConfig(input = {}) {
  const payload = normalizeOverlayConfig(input);
  try {
    fs.mkdirSync(path.dirname(OVERLAY_CONFIG_FILE), { recursive: true });
    fs.writeFileSync(OVERLAY_CONFIG_FILE, JSON.stringify(payload), 'utf8');
  } catch (error) {
    log(`写入悬浮宠物外观配置失败：${error.message}`);
  }
  return payload;
}

function sendOverlay(message) {
  if (message?.type === 'state' && typeof message.state === 'string') {
    writeOverlayState(message.state, message.label, message.progress, message.prop, message.activity);
    armStaleWatchdog(message.state);
  }
  if (!overlayProcess?.stdin?.writable) return false;
  try {
    overlayProcess.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  } catch (error) {
    log(`发送悬浮宠物消息失败：${error.message}`);
    return false;
  }
}

function waitForSpawn(child, timeout) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(true), timeout);
    child.once('spawn', () => finish(true));
    child.once('error', () => finish(false));
  });
}

function readOverlayAlive() {
  try {
    return JSON.parse(fs.readFileSync(OVERLAY_ALIVE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function overlayIsAlive() {
  const data = readOverlayAlive();
  return Number(data?.ts) > Date.now() - 6000 && Number(data?.pid) > 0;
}

function listOverlayPids(executable) {
  if (process.platform === 'win32') return [];
  try {
    const output = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
    const pids = [];
    for (const line of output.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(.*)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const command = match[2].trim();
      if (!pid || pid === process.pid) continue;
      if (command === executable || command.startsWith(`${executable} `)) pids.push(pid);
    }
    return pids;
  } catch {
    return [];
  }
}

function killStaleOverlayProcesses(keepPids = []) {
  if (process.platform === 'win32') return;
  const executable = path.join(os.homedir(), '.aipets', 'runtime', 'overlay', 'AIPetsOverlay');
  if (!fs.existsSync(executable)) return;
  const keep = new Set(keepPids.map(Number).filter((pid) => Number.isFinite(pid) && pid > 0));
  for (const pid of listOverlayPids(executable)) {
    if (keep.has(pid)) continue;
    try {
      process.kill(pid, 'SIGTERM');
      log(`已清理残留悬浮宠物进程：${pid}`);
    } catch {
    }
  }
}

async function startOverlay() {
  if (overlayProcess && !overlayProcess.killed) return true;

  // 旧版 Swift 悬浮窗不写心跳，桥重启后会漏掉它。启动前先清扫这些孤儿，
  // 否则用户桌面上会同时出现两个宠物，且旧的那个没有 stdin/心跳可以关。
  const aliveData = readOverlayAlive();
  const alivePid = Number(aliveData?.pid);
  killStaleOverlayProcesses([alivePid, overlayProcess?.pid]);

  // 已有手动启动的悬浮窗（心跳新鲜）就直接复用，避免拉起第二个实例
  if (overlayIsAlive()) {
    sendOverlay({ type: 'state', state: lastPetState, label: lastPetLabel, progress: lastPetProgress, prop: lastPetProp, activity: lastPetActivity });
    if (lastHud) sendOverlay({ type: 'hud', hud: lastHud });
    log('检测到已运行的悬浮宠物，直接复用');
    return true;
  }

  const { command, args } = getOverlayCommand();
  if (!fs.existsSync(command)) {
    log(`悬浮宠物程序不存在：${command}`);
    return false;
  }

  try {
    overlayClosing = false;
    overlayStartedAt = Date.now();
    // 独立进程：本机桥随扩展 service worker 休眠而重启，宠物不应该被一起带走。
    // 保留 stdin 管道给状态/配置/拖拽消息；Swift 侧遇到 EOF 只会停止读 stdin，不再退出。
    const child = spawn(command, args, {
      stdio: ['pipe', 'ignore', 'inherit'],
      detached: true,
      env: { ...process.env }
    });
    child.unref();
    overlayProcess = child;
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      log(`悬浮宠物启动失败：${error.message}`);
      if (overlayProcess === child) overlayProcess = null;
    });
    child.on('exit', (code, signal) => {
      log(`悬浮宠物已退出：${code ?? signal ?? 'unknown'}`);
      if (overlayProcess === child) overlayProcess = null;
      // 刚启动就退出，说明没跑起来，通知扩展回退到内置宠物窗口
      if (!overlayClosing && Date.now() - overlayStartedAt < 6000) {
        sendToExtension({ type: 'PET_STATUS', open: false, error: '悬浮宠物启动失败，请查看本机桥日志' });
      }
    });
    const spawned = await waitForSpawn(child, 2500);
    if (!spawned) {
      overlayProcess = null;
      return false;
    }

    // 启动后补一次外观配置：URL 参数可能没带上最新皮肤，stdin 这条链路最可靠
    sendOverlay({ type: 'config', config: readOverlayConfig() });
    sendOverlay({ type: 'state', state: lastPetState, label: lastPetLabel, progress: lastPetProgress, prop: lastPetProp, activity: lastPetActivity });
    if (lastHud) sendOverlay({ type: 'hud', hud: lastHud });
    log('悬浮宠物已启动');
    return true;
  } catch (error) {
    log(`悬浮宠物启动异常：${error.message}`);
    overlayProcess = null;
    return false;
  }
}

function stopOverlay() {
  if (!overlayProcess) {
    // 复用的手动实例：按心跳里的 pid 关掉
    try {
      const data = readOverlayAlive();
      if (Number(data?.ts) > Date.now() - 6000 && Number(data?.pid)) {
        process.kill(Number(data.pid));
        fs.rmSync(OVERLAY_ALIVE_FILE, { force: true });
        log('已关闭复用中的悬浮宠物');
      }
    } catch {
    }
    killStaleOverlayProcesses();
    return;
  }
  overlayClosing = true;
  const processToStop = overlayProcess;
  overlayProcess = null;
  setTimeout(() => {
    try {
      processToStop.kill();
    } catch {
    }
    killStaleOverlayProcesses();
    try {
      fs.rmSync(OVERLAY_ALIVE_FILE, { force: true });
    } catch {
    }
  }, 300);
  log('悬浮宠物已请求关闭');
}

async function handleNativeMessage(message) {
  if (!message || typeof message !== 'object') return;

  switch (normalizeNativeType(message.type)) {
    case 'HELLO':
      connected = true;
      sendToExtension(configMessage());
      if (pendingServerError) {
        sendToExtension({ type: 'ERROR', message: pendingServerError });
      }
      flushEventQueue();
      break;
    case 'PING':
      sendToExtension({ type: 'PONG', ts: Date.now() });
      break;
    case 'GET_CONFIG':
      sendToExtension(configMessage());
      break;
    case 'SET_CONFIG': {
      const nextPort = Number(message?.config?.port);
      if (!Number.isInteger(nextPort) || nextPort <= 0 || nextPort > 65535) {
        sendToExtension({ type: 'ERROR', message: '端口不合法' });
        return;
      }

      const nextConfig = writeConfig({ ...config, port: nextPort });
      const changed = nextConfig.port !== config.port;
      config = nextConfig;
      sendToExtension(configMessage());
      if (changed) {
        restartServer();
      }
      break;
    }
    case 'OPEN_PET': {
      if (typeof message.state === 'string' && message.state) {
        lastPetState = message.state;
      }
      if (typeof message.label === 'string') {
        lastPetLabel = message.label;
      }
      const opened = await startOverlay();
      sendToExtension({
        type: 'PET_STATUS',
        open: opened,
        error: opened ? '' : '悬浮宠物程序未安装，请重新执行 Native Host 安装命令'
      });
      break;
    }
    case 'CLOSE_PET':
      stopOverlay();
      sendToExtension({ type: 'PET_STATUS', open: false });
      break;
    case 'PET_STATE':
      if (typeof message.state === 'string' && message.state) {
        lastPetState = message.state;
        if (typeof message.label === 'string') lastPetLabel = message.label;
        if (Number.isFinite(message.progress)) lastPetProgress = Number(message.progress);
        else if (!BUSY_STATES.has(lastPetState)) lastPetProgress = null;
        if (typeof message.prop === 'string') lastPetProp = message.prop;
        lastPetActivity = typeof message.activity === 'string' ? message.activity.slice(0, 16) : '';
        sendOverlay({ type: 'state', state: lastPetState, label: lastPetLabel, progress: lastPetProgress, prop: lastPetProp, activity: lastPetActivity });
      }
      break;
    case 'PET_CONFIG': {
      const next = writeOverlayConfig(message.config || message);
      sendOverlay({ type: 'config', config: next });
      break;
    }
    case 'TOOL_HUD': {
      lastHud = message.hud && typeof message.hud === 'object' ? message.hud : {};
      writeHudFile(lastHud);
      sendOverlay({ type: 'hud', hud: lastHud });
      break;
    }
    case 'STOP':
      sendToExtension({ type: 'STOPPED' });
      setTimeout(shutdown, 80);
      break;
    default:
      sendToExtension({ type: 'ERROR', message: `未知消息类型：${message.type || '空'}` });
  }
}

function flushEventQueue() {
  while (eventQueue.length > 0 && connected) {
    const event = eventQueue.shift();
    if (!sendToExtension({ type: 'TASK_EVENT', payload: event })) {
      eventQueue.unshift(event);
      break;
    }
  }
}

function queueEvent(event) {
  eventQueue.push(event);
  while (eventQueue.length > EVENT_QUEUE_LIMIT) {
    eventQueue.shift();
  }
}

function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = Buffer.alloc(0);
    request.on('data', (chunk) => {
      body = Buffer.concat([body, chunk]);
      if (body.length > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        request.destroy();
      }
    });
    request.on('end', () => resolve(body.toString('utf8')));
    request.on('error', reject);
  });
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  response.end(payload);
}

function handleOrigin(request, response) {
  const origin = request.headers.origin;
  if (!origin) return true;

  const allowed = new Set([`chrome-extension://${request.headers['x-extension-id'] || ''}`]);
  if (origin.startsWith('chrome-extension://') && !allowed.has(origin)) {
    sendJson(response, 403, { ok: false, error: 'Origin not allowed' });
    return false;
  }
  if (!origin.startsWith('chrome-extension://')) {
    sendJson(response, 403, { ok: false, error: 'Origin not allowed' });
    return false;
  }
  return true;
}

async function handleRequest(request, response) {
  const url = new URL(request.url || '/', `http://127.0.0.1:${config.port}`);
  const pathname = url.pathname;

  if (!handleOrigin(request, response)) return;

  if (request.method === 'OPTIONS') {
    response.writeHead(204, { 'Cache-Control': 'no-store' });
    response.end();
    return;
  }

  if (request.method === 'GET' && pathname === '/health') {
    sendJson(response, 200, { ok: true, version: VERSION, port: config.port });
    return;
  }

  if (request.method !== 'POST' || pathname !== '/notify') {
    sendJson(response, 404, { ok: false, error: 'Not found' });
    return;
  }

  let input;
  try {
    input = JSON.parse(await readBody(request));
  } catch (error) {
    sendJson(response, 400, { ok: false, error: error.message || '请求体不是合法 JSON' });
    return;
  }

  if (!safeTokenEqual(input?.token, config.token)) {
    sendJson(response, 401, { ok: false, error: 'Token 无效' });
    return;
  }

  let event;
  try {
    event = normalizeEvent(input);
  } catch (error) {
    sendJson(response, 400, { ok: false, error: error.message });
    return;
  }

  queueEvent(event);
  watchTranscript(input?.transcriptPath);
  setPetState(event.state, event.label, { progress: event.progress, prop: event.prop, activity: event.activity });
  const delivered = sendToExtension({ type: 'TASK_EVENT', payload: event });
  sendJson(response, 200, {
    ok: true,
    taskId: event.taskId,
    queued: !delivered,
    state: event.state,
    activity: event.activity
  });
}

function startServer() {
  server = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      log(`处理请求失败：${error.stack || error.message}`);
      if (!response.headersSent) {
        sendJson(response, 500, { ok: false, error: 'Internal error' });
      }
    });
  });

  server.on('error', (error) => {
    log(`本机桥服务错误：${error.message}`);
    const detail = error?.code === 'EADDRINUSE'
      ? `端口 ${config.port} 已被占用，请编辑 ~/.aipets/config.json 更换端口后重新启动本机桥。`
      : error.message;
    pendingServerError = detail;
    sendToExtension({ type: 'ERROR', message: detail });
  });

  server.listen(config.port, '127.0.0.1', () => {
    log(`本机桥已启动：http://127.0.0.1:${config.port}`);
  });
}

function restartServer() {
  if (!server) {
    startServer();
    return;
  }

  server.close(() => {
    startServer();
  });
}

function shutdown() {
  // 注意：不在这里杀宠物。扩展的 service worker 会周期性休眠/唤醒，本机桥跟着退出重启，
  // 如果顺手把悬浮宠物一起带走，宠物就会反复重启，看起来像“失去控制”。
  // 宠物只在 CLOSE_PET 或托盘菜单“退出”时关闭；桥重启后按心跳文件复用同一个实例。
  if (server) {
    server.close(() => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

startServer();
log(`Native Host 已就绪，配置文件：${getConfigMeta().configPath}`);
