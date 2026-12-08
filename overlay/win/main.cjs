const { app, BrowserWindow, Menu, Tray, nativeImage, screen } = require('electron');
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
// Windows 下 GUI 子进程收不到父进程写进 stdin 的管道数据，改用状态文件做 IPC
const STATE_FILE = path.join(os.homedir(), '.aipets', 'overlay-state.json');
const ALIVE_FILE = path.join(os.homedir(), '.aipets', 'overlay-alive.json');

const WIN_WIDTH = 220;
const WIN_HEIGHT = 236;
const VALID_STATES = new Set(['idle', 'thinking', 'running', 'waiting', 'success', 'error']);

let win = null;
let tray = null;
let loaded = false;
let pendingState = 'idle';
let pendingLabel = '';
let clickThrough = false;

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

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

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
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const area = display.workArea;
  const x = saved ? saved.x : area.x + area.width - WIN_WIDTH - 24;
  const y = saved ? saved.y : area.y + area.height - WIN_HEIGHT - 12;

  debugLog('display', JSON.stringify(display.bounds), 'workArea', JSON.stringify(area), 'saved', JSON.stringify(saved), 'target', x, y);

  win = new BrowserWindow({
    width: WIN_WIDTH,
    height: WIN_HEIGHT,
    x,
    y,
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
      sandbox: true
    }
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setMenuBarVisibility(false);
  win.loadFile(PET_PAGE, { query: { float: '1' } });

  win.webContents.on('did-finish-load', () => {
    loaded = true;
    if (!readStateFile()) applyState(pendingState, pendingLabel);
  });

  win.once('ready-to-show', () => {
    win.showInactive();
    // 默认让透明区域鼠标穿透，只有指针落在宠物身上才恢复交互（拖拽/点击）
    win.setIgnoreMouseEvents(true, { forward: true });
    startHoverWatch();
    debugLog('bounds', JSON.stringify(win.getBounds()));
  });

  win.on('move', debounce(savePosition, 350));
  win.on('closed', () => {
    stopHoverWatch();
    win = null;
  });
}

function applyState(state, label) {
  const next = VALID_STATES.has(state) ? state : 'idle';
  pendingState = next;
  pendingLabel = typeof label === 'string' ? label : '';
  if (!win || win.isDestroyed() || !loaded) return;
  win.webContents
    .executeJavaScript(
      `window.setPetState && window.setPetState(${JSON.stringify(next)}, { label: ${JSON.stringify(
        pendingLabel
      )} })`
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
    applyState(data.state, typeof data.label === 'string' ? data.label : '');
    debugLog('state-file', data.state, ts);
    return true;
  } catch {
    return false;
  }
}

fs.watchFile(STATE_FILE, { interval: 150 }, () => {
  readStateFile();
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
const PET_BOX = { left: 27, top: 35, right: 193, bottom: 201 };
let hoverTimer = null;
let hoverInteractive = null;

function stopHoverWatch() {
  if (hoverTimer) {
    clearInterval(hoverTimer);
    hoverTimer = null;
  }
}

function startHoverWatch() {
  stopHoverWatch();
  hoverTimer = setInterval(() => {
    if (!win || win.isDestroyed() || clickThrough) return;
    const point = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const pad = 6;
    const inside =
      point.x >= bounds.x + PET_BOX.left - pad &&
      point.x <= bounds.x + PET_BOX.right + pad &&
      point.y >= bounds.y + PET_BOX.top - pad &&
      point.y <= bounds.y + PET_BOX.bottom + pad;
    if (inside === hoverInteractive) return;
    hoverInteractive = inside;
    win.setIgnoreMouseEvents(!inside, { forward: true });
    debugLog('hover', inside);
  }, 100);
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

function handleMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }

  switch (message?.type) {
    case 'state':
      applyState(message.state);
      break;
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