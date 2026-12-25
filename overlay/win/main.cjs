const { app, BrowserWindow, Menu, Tray, nativeImage, screen, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
// 开发态用仓库里的宠物页，安装后运行时目录里也有一份（macOS 的 Swift 壳共用同一页面）
const PET_PAGE = [
  path.join(ROOT, 'extension', 'pet', 'pet.html'),
  path.join(__dirname, '..', 'pet', 'pet.html')
].find((candidate) => fs.existsSync(candidate)) || path.join(ROOT, 'extension', 'pet', 'pet.html');
const LOGO = path.join(ROOT, 'logo.png');
const POS_FILE = path.join(os.homedir(), '.aipets', 'overlay-win.json');
// 外观配置由本机桥写入：尺寸档位 / 动效强度
const CONFIG_FILE = path.join(os.homedir(), '.aipets', 'overlay-config.json');
// Windows 下 GUI 子进程收不到父进程写进 stdin 的管道数据，改用状态文件做 IPC
const STATE_FILE = path.join(os.homedir(), '.aipets', 'overlay-state.json');
// 工具 HUD：番茄倒计时 / 远眺提示，由本机桥写入，这里轮询
const HUD_FILE = path.join(os.homedir(), '.aipets', 'overlay-hud.json');
const ALIVE_FILE = path.join(os.homedir(), '.aipets', 'overlay-alive.json');

const WIN_WIDTH = 220;
const WIN_HEIGHT = 236;
// 尺寸连续可调：百分比 100 = 一期大小（宠物 166px），窗口按同一比例放大
const PET_BASE_PX = 166;
const PET_SIZE_MIN = 100;
const PET_SIZE_MAX = 300;
function clampPetSize(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return PET_SIZE_MIN;
  return Math.min(PET_SIZE_MAX, Math.max(PET_SIZE_MIN, Math.round(numeric)));
}
function dimsForPetSize(value) {
  const scale = clampPetSize(value) / 100;
  return {
    width: Math.round(WIN_WIDTH * scale),
    height: Math.round(WIN_HEIGHT * scale)
  };
}
// 宠物命中区（100% 档坐标），其他档位按窗口宽度等比放大
const PET_BOX_BASE = { left: 27, top: 35, right: 193, bottom: 201 };
const VALID_STATES = new Set(['idle', 'thinking', 'running', 'waiting', 'success', 'error']);

let win = null;
let tray = null;
let loaded = false;
let pendingState = 'idle';
let pendingLabel = '';
let pendingProgress = null;
let pendingProp = '';
let clickThrough = false;
let lastHudRaw = '';
// 拖拽物理：从窗口位移估算水平速度，推给渲染层做悬空/倾斜/落地/晕乎
const dragWatch = { lastX: null, lastY: null, lastT: 0, lastVx: 0, lastVy: 0, active: false, endTimer: null, skipUntil: 0 };

app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

function readPosition() {
  try {
    const data = JSON.parse(fs.readFileSync(POS_FILE, 'utf8'));
    if (Number.isFinite(data?.x) && Number.isFinite(data?.y)) return data;
  } catch {
  }
  return null;
}

function savePosition() {
  if (!win || win.isDestroyed()) return;
  try {
    const [x, y] = win.getPosition();
    fs.mkdirSync(path.dirname(POS_FILE), { recursive: true });
    fs.writeFileSync(POS_FILE, JSON.stringify({ x, y }), 'utf8');
  } catch {
  }
}

function readOverlayConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (data && typeof data === 'object') return data;
  } catch {
  }
  return {};
}

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

const savePositionDebounced = debounce(savePosition, 350);

function debugLog(...args) {
  if (!process.env.AIPETS_DEBUG) return;
  try {
    fs.appendFileSync(
      path.join(os.homedir(), '.aipets', 'overlay-win.log'),
      `[${new Date().toISOString()}] ${args.join(' ')}\n`
    );
  } catch {
  }
}

function createWindow() {
  const saved = readPosition();
  const config = readOverlayConfig();
  const startSize = clampPetSize(config.petSize);
  const startMotion = ['quiet', 'normal', 'lively'].includes(config.petMotion) ? config.petMotion : 'normal';
  const startDim = dimsForPetSize(startSize);
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const area = display.workArea;
  const x = saved ? saved.x : area.x + area.width - startDim.width - 24;
  const y = saved ? saved.y : area.y + area.height - startDim.height - 12;
  // 换档后旧坐标可能把窗口顶出屏幕，夹回工作区
  const clampedX = Math.min(Math.max(x, area.x), Math.max(area.x, area.x + area.width - startDim.width));
  const clampedY = Math.min(Math.max(y, area.y), Math.max(area.y, area.y + area.height - startDim.height));

  debugLog('display', JSON.stringify(display.bounds), 'workArea', JSON.stringify(area), 'saved', JSON.stringify(saved), 'target', clampedX, clampedY, 'size', startSize);

  win = new BrowserWindow({
    width: startDim.width,
    height: startDim.height,
    x: clampedX,
    y: clampedY,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    roundedCorners: false,
    show: false,
    title: '噼里啪啦',
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setMenuBarVisibility(false);
  const startSkin = ['default', 'knight'].includes(config.petSkin) ? config.petSkin : 'default';
  win.loadFile(PET_PAGE, { query: { float: '1', size: startSize, motion: startMotion, skin: startSkin } });

  win.webContents.on('did-finish-load', () => {
    loaded = true;
    if (!readStateFile()) applyState(pendingState, pendingLabel, pendingProgress, pendingProp);
    readHudFile();
  });

  win.once('ready-to-show', () => {
    win.showInactive();
    // 默认让透明区域鼠标穿透，只有指针落在宠物身上才恢复交互（拖拽/点击）
    win.setIgnoreMouseEvents(true, { forward: true });
    startHoverWatch();
    startCursorWatch();
    debugLog('bounds', JSON.stringify(win.getBounds()));
  });

  win.on('move', () => {
    handleWinMove();
    savePositionDebounced();
  });
  win.on('closed', () => {
    stopHoverWatch();
    stopCursorWatch();
    clearTimeout(dragWatch.endTimer);
    dragWatch.endTimer = null;
    dragWatch.active = false;
    win = null;
  });
}

function pushDrag(phase, vx = 0, vy = 0) {
  if (!win || win.isDestroyed() || !loaded) return;
  win.webContents.send('pet:drag', { phase, vx, vy });
}

function handleWinMove() {
  if (!win || win.isDestroyed()) return;
  const now = performance.now();
  if (now < dragWatch.skipUntil) {
    dragWatch.lastX = null;
    dragWatch.lastY = null;
    return;
  }
  const bounds = win.getBounds();
  if (dragWatch.lastX === null) {
    dragWatch.lastX = bounds.x;
    dragWatch.lastY = bounds.y;
    dragWatch.lastT = now;
    return;
  }
  const dx = bounds.x - dragWatch.lastX;
  const dy = bounds.y - dragWatch.lastY;
  if (!dx && !dy) return;
  const dt = Math.max(8, now - dragWatch.lastT);
  const vx = dx / dt;
  const vy = dy / dt;
  if (!dragWatch.active) {
    if (Math.hypot(dx, dy) < 1) return;
    dragWatch.active = true;
    pushDrag('start', vx, vy);
  }
  dragWatch.lastX = bounds.x;
  dragWatch.lastY = bounds.y;
  dragWatch.lastT = now;
  dragWatch.lastVx = vx;
  dragWatch.lastVy = vy;
  pushDrag('move', vx, vy);
  clearTimeout(dragWatch.endTimer);
  dragWatch.endTimer = setTimeout(() => {
    dragWatch.active = false;
    dragWatch.lastX = null;
    dragWatch.lastY = null;
    pushDrag('end', dragWatch.lastVx, dragWatch.lastVy);
  }, 140);
}

function applyState(state, label, progress = null, prop = '') {
  const next = VALID_STATES.has(state) ? state : 'idle';
  pendingState = next;
  pendingLabel = typeof label === 'string' ? label : '';
  pendingProgress = Number.isFinite(progress) ? Number(progress) : null;
  pendingProp = typeof prop === 'string' ? prop : '';
  if (!win || win.isDestroyed() || !loaded) return;
  win.webContents
    .executeJavaScript(
      `window.setPetState && window.setPetState(${JSON.stringify(next)}, ${JSON.stringify({
        label: pendingLabel,
        progress: pendingProgress,
        prop: pendingProp
      })})`
    )
    .catch(() => {});
}

/* 状态文件：本机桥每次推送都会改写 ts，这里轮询文件变化并驱动动画 */
let lastStateTs = 0;

function readStateFile() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!data || typeof data.state !== 'string') return false;
    const ts = Number(data.ts) || 0;
    if (ts <= lastStateTs) return false;
    if (lastStateTs === 0 && Date.now() - ts > 8000) {
      lastStateTs = ts;
      return false;
    }
    lastStateTs = ts;
    applyState(
      data.state,
      typeof data.label === 'string' ? data.label : '',
      Number.isFinite(data.progress) ? Number(data.progress) : null,
      typeof data.prop === 'string' ? data.prop : ''
    );
    debugLog('state-file', data.state, ts);
    return true;
  } catch {
    return false;
  }
}

fs.watchFile(STATE_FILE, { interval: 150 }, () => {
  readStateFile();
});

function applyHud(hud) {
  if (!win || win.isDestroyed() || !loaded) return;
  win.webContents
    .executeJavaScript(`window.setToolHud && window.setToolHud(${JSON.stringify(hud || {})})`)
    .catch(() => {});
}

function readHudFile() {
  try {
    const raw = fs.readFileSync(HUD_FILE, 'utf8');
    if (raw === lastHudRaw) return false;
    lastHudRaw = raw;
    applyHud(JSON.parse(raw));
    return true;
  } catch {
    return false;
  }
}

fs.watchFile(HUD_FILE, { interval: 300 }, () => {
  readHudFile();
});

/* 外观配置同样走文件：本机桥改完配置后这里跟上，窗口和宠物页一起变 */
fs.watchFile(CONFIG_FILE, { interval: 300 }, () => {
  const config = readOverlayConfig();
  if (config.petSize !== undefined) setWindowSize(config.petSize);
  applyConfigToPage(config);
});

/* 心跳：本机桥据此判断是否已有悬浮窗在跑，避免重复拉起第二个实例 */
function writeHeartbeat() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(ALIVE_FILE, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
  } catch {
  }
}

app.whenReady().then(() => {
  writeHeartbeat();
  setInterval(writeHeartbeat, 2000);
});

function toggleClickThrough(value) {
  clickThrough = Boolean(value);
  if (!win || win.isDestroyed()) return;
  win.setIgnoreMouseEvents(clickThrough, { forward: true });
  refreshTrayMenu();
}

/* 透明区域默认穿透：主进程轮询指针位置，只有落在宠物身上才恢复交互 */
let hoverTimer = null;
let hoverInteractive = null;
let cursorTimer = null;

function stopHoverWatch() {
  if (hoverTimer) {
    clearInterval(hoverTimer);
    hoverTimer = null;
  }
}

/* 命中区按当前窗口宽度等比缩放，避免放大后拖不到宠物边缘 */
function petBoxFor(bounds) {
  const scale = bounds.width / WIN_WIDTH;
  return {
    left: bounds.x + PET_BOX_BASE.left * scale,
    top: bounds.y + PET_BOX_BASE.top * scale,
    right: bounds.x + PET_BOX_BASE.right * scale,
    bottom: bounds.y + PET_BOX_BASE.bottom * scale
  };
}

function startHoverWatch() {
  stopHoverWatch();
  hoverTimer = setInterval(() => {
    if (!win || win.isDestroyed() || clickThrough) return;
    const point = screen.getCursorScreenPoint();
    const box = petBoxFor(win.getBounds());
    const pad = 6;
    const inside =
      point.x >= box.left - pad &&
      point.x <= box.right + pad &&
      point.y >= box.top - pad &&
      point.y <= box.bottom + pad;
    if (inside === hoverInteractive) return;
    hoverInteractive = inside;
    win.setIgnoreMouseEvents(!inside, { forward: true });
    debugLog('hover', inside);
  }, 100);
}

/* 尺寸切换：保持右下角不动，窗口按百分比放大，页面自己缩放宠物 */
function setWindowSize(value) {
  if (!win || win.isDestroyed()) return;
  const size = clampPetSize(value);
  const next = dimsForPetSize(size);
  const current = win.getBounds();
  if (Math.abs(current.width - next.width) < 2 && Math.abs(current.height - next.height) < 2) return;

  const area = screen.getDisplayMatching(current).workArea;
  const width = Math.min(next.width, area.width);
  const height = Math.min(next.height, area.height);
  const x = Math.min(
    Math.max(current.x + current.width - width, area.x),
    Math.max(area.x, area.x + area.width - width)
  );
  const y = Math.min(
    Math.max(current.y + current.height - height, area.y),
    Math.max(area.y, area.y + area.height - height)
  );

  // 窗口尺寸变化也会触发 move，别让等比缩放被当成拖拽
  dragWatch.skipUntil = performance.now() + 400;
  dragWatch.lastX = null;
  dragWatch.lastY = null;
  win.setBounds({ x, y, width, height });
  savePosition();
  debugLog('size', size, JSON.stringify({ width, height }));
}

ipcMain.on('pet:size', (_event, size) => {
  setWindowSize(size);
});

/* 全局光标：主进程只喂窗口内坐标，眼球位移由页面计算 */
function startCursorWatch() {
  stopCursorWatch();
  cursorTimer = setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    const point = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    win.webContents.send('pet:cursor', { x: point.x - bounds.x, y: point.y - bounds.y });
  }, 70);
}

function stopCursorWatch() {
  if (cursorTimer) {
    clearInterval(cursorTimer);
    cursorTimer = null;
  }
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(LOGO).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.setToolTip('噼里啪啦 · 桌面宠物');
    tray.on('click', () => {
      if (win && !win.isDestroyed()) win.showInactive();
    });
    refreshTrayMenu();
  } catch {
    tray = null;
  }
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: '显示宠物',
      click: () => {
        if (win && !win.isDestroyed()) win.showInactive();
      }
    },
    {
      label: '一键置顶',
      type: 'checkbox',
      checked: true,
      click: (item) => {
        if (win && !win.isDestroyed()) win.setAlwaysOnTop(item.checked, 'screen-saver');
      }
    },
    {
      label: '鼠标穿透',
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => toggleClickThrough(item.checked)
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]));
}

/* 把外观配置喂给宠物页：尺寸百分比 + 动效强度 */
function applyConfigToPage(config = {}) {
  if (!win || win.isDestroyed() || !loaded) return;
  win.webContents
    .executeJavaScript(
      `window.setPetConfig && window.setPetConfig(${JSON.stringify({
        size: config.petSize,
        motion: config.petMotion,
        skin: config.petSkin
      })})`
    )
    .catch(() => {});
}

function handleMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }

  switch (message?.type) {
    case 'state':
      applyState(message.state, message.label, message.progress, message.prop);
      break;
    case 'config': {
      const config = message.config || {};
      if (config.petSize !== undefined) setWindowSize(config.petSize);
      applyConfigToPage(config);
      break;
    }
    case 'close':
      app.quit();
      break;
    default:
      break;
  }
}

process.stdin.setEncoding('utf8');
let buffer = '';
let sawInput = false;
process.stdin.on('data', (chunk) => {
  sawInput = true;
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) handleMessage(line);
    index = buffer.indexOf('\n');
  }
});

// 由本机桥托管时，stdin 关闭意味着桥已退出，一起退出；手动启动则保持运行
process.stdin.on('end', () => {
  if (sawInput) app.quit();
});

app.on('second-instance', () => {
  if (win && !win.isDestroyed()) win.showInactive();
});

app.on('window-all-closed', () => app.quit());

app.whenReady().then(() => {
  if (process.platform === 'win32') app.setAppUserModelId('com.aipets.overlay');
  // macOS 下不占 Dock、不进程序坞，只留桌面宠物
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  createWindow();
  createTray();
});