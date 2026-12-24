import {
  DEFAULT_CONFIG,
  HISTORY_LIMIT,
  SUPPORTED_ACTIVITIES,
  SUPPORTED_STATES,
  activeCount,
  badgeCount,
  dominantState,
  formatDuration,
  normalizeConfig,
  normalizeTs,
  shouldNotify,
  shouldPlaySound,
  sourceLabel,
  stateLabel,
  trimHistory
} from './shared.js';
import {
  getLastHud,
  getToolState,
  refreshHud,
  setToast,
  setToolAdapters
} from './tools/runtime.js';
import { touchActivity } from './tools/nightwrap.js';
import {
  getToolsSnapshot,
  initTools,
  onToolAlarm,
  resumeTools,
  runToolCommand,
  updateToolConfig
} from './tools/registry.js';

const HOST_NAME = 'com.aipets.bridge';
const ICONS = {
  idle: 'assets/icon-idle.svg',
  thinking: 'assets/icon-thinking.svg',
  running: 'assets/icon-running.svg',
  waiting: 'assets/icon-waiting.svg',
  success: 'assets/icon-success.svg',
  error: 'assets/icon-error.svg'
};
const ICON_COLORS = {
  idle: '#d98553',
  thinking: '#c07d94',
  running: '#d96f31',
  waiting: '#c1891c',
  success: '#5f9e58',
  error: '#c85a4f'
};

// 内置宠物窗口：100% 时 200×280，随尺寸百分比等比放大，但不超出屏幕工作区
const PET_WINDOW_BASE = { width: 200, height: 280 };

function petWindowDims(percent, area) {
  const scale = Math.max(1, Number(percent) || 100) / 100;
  const width = Math.round(PET_WINDOW_BASE.width * scale);
  const height = Math.round(PET_WINDOW_BASE.height * scale);
  if (!area) return { width, height };
  return {
    width: Math.min(width, Math.max(PET_WINDOW_BASE.width, area.width - 40)),
    height: Math.min(height, Math.max(PET_WINDOW_BASE.height, area.height - 40))
  };
}

let nativePort = null;
let intentionalDisconnect = false;
let petOpen = false;
let iconAlarmName = 'reset-icon';
const notificationTasks = new Map();
const toolNotifications = new Map();
const connection = {
  connected: false,
  error: ''
};

/* 工具运行时只通过这几个口子往外说话，避免工具直接依赖 background */
setToolAdapters({
  sendHud(hud) {
    broadcast('TOOL_HUD', { hud });
    if (nativePort) {
      try {
        nativePort.postMessage({ type: 'TOOL_HUD', hud });
      } catch {
      }
    }
  },
  notify(payload) {
    getConfig()
      .then((config) => {
        if (config.toolDndUntil > Date.now() && payload?.urgent !== true) return null;
        return createToolNotification(payload);
      })
      .catch(() => {});
  },
  sound(state) {
    getConfig()
      .then((config) => {
        if (config.toolDndUntil > Date.now()) return null;
        if (config.soundEnabled) return playSound(config.volume, state);
        return null;
      })
      .catch(() => {});
  },
  refreshIndicators() {
    getTasks()
      .then((tasks) => refreshIndicators(tasks))
      .catch(() => {});
  }
});

chrome.alarms.create('bridge-reconnect', { periodInMinutes: 1 });

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'toggle-pomodoro',
      title: '开始 / 暂停番茄钟',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'rest-eyes',
      title: '现在歇一会儿',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'toggle-dnd',
      title: '切换 1 小时免打扰',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'toggle-pet',
      title: '显示 / 收起宠物',
      contexts: ['action']
    });
  });
}

async function togglePomodoro() {
  const state = await getToolState('pomodoro', { status: 'idle' });
  const command = state.status === 'focus' ? 'pause' : state.status === 'paused' ? 'resume' : 'start';
  await runToolCommand('pomodoro', command);
  await refreshHud();
  await broadcast('TOOL_STATE_UPDATED', { tool: 'pomodoro' });
}

async function toggleDnd(minutes = 60) {
  const config = await getConfig();
  const next = config.toolDndUntil > Date.now() ? 0 : Date.now() + Math.max(1, Number(minutes) || 60) * 60000;
  await setConfig({ toolDndUntil: next });
  await broadcast('CONFIG_UPDATED', { toolDndUntil: next });
  await setToast(next ? `免打扰 ${minutes} 分钟` : '免打扰已关闭', 3000);
  return next;
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-pomodoro') {
    togglePomodoro().catch(() => {});
  } else if (command === 'rest-eyes') {
    runToolCommand('microbreak', 'rest-now').catch(() => {});
  } else if (command === 'toggle-dnd') {
    toggleDnd(60).catch(() => {});
  }
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === 'toggle-pomodoro') {
    togglePomodoro().catch(() => {});
  } else if (info.menuItemId === 'rest-eyes') {
    runToolCommand('microbreak', 'rest-now').catch(() => {});
  } else if (info.menuItemId === 'toggle-dnd') {
    toggleDnd(60).catch(() => {});
  } else if (info.menuItemId === 'toggle-pet') {
    (petOpen ? closePet() : openPet()).catch(() => {});
  }
});

chrome.idle.setDetectionInterval(60);
chrome.idle.onStateChanged.addListener((state) => {
  if (state !== 'active') return;
  touchActivity().catch(() => {});
  resumeTools().catch(() => {});
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get({ config: DEFAULT_CONFIG });
  await chrome.storage.local.set({ config: normalizeConfig(stored.config), tasks: {}, history: [] });
  setupContextMenus();
  await initTools();
});

chrome.runtime.onStartup.addListener(async () => {
  chrome.alarms.create('bridge-reconnect', { periodInMinutes: 1 });
  setupContextMenus();
  await initTools();
  const config = await getConfig();
  if (config.bridgeEnabled) {
    await connectBridge();
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'bridge-reconnect' && !nativePort) {
    const config = await getConfig();
    if (config.bridgeEnabled) {
      await connectBridge();
    }
  }

  if (alarm.name === iconAlarmName) {
    const tasks = await getTasks();
    await setActionIcon(dominantState(tasks));
  }

  await onToolAlarm(alarm.name);
});

chrome.notifications.onClicked.addListener((notificationId) => {
  if (toolNotifications.has(notificationId)) {
    toolNotifications.delete(notificationId);
    chrome.notifications.clear(notificationId);
    return;
  }
  openHistory(notificationTasks.get(notificationId));
});

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  const toolAction = toolNotifications.get(notificationId);
  if (toolAction) {
    toolNotifications.delete(notificationId);
    chrome.notifications.clear(notificationId);
    const command = toolAction.commands?.[buttonIndex] || (buttonIndex === 0 ? toolAction.action : null);
    if (command) {
      runToolCommand(toolAction.tool, command).then(() => refreshHud()).catch(() => {});
    }
    return;
  }
  if (buttonIndex === 0) {
    openHistory(notificationTasks.get(notificationId));
  }
});

chrome.windows.onFocusChanged.addListener(() => {
  touchActivity().catch(() => {});
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const config = await getConfig();
  if (config.petWindowId === windowId) {
    petOpen = false;
    await setConfig({ petWindowId: null });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleExtensionMessage(message, sender)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
  return true;
});

async function getConfig() {
  const stored = await chrome.storage.local.get({ config: DEFAULT_CONFIG });
  return normalizeConfig(stored.config);
}

async function setConfig(partial) {
  const current = await getConfig();
  const next = normalizeConfig({ ...current, ...partial });
  await chrome.storage.local.set({ config: next });

  if (nativePort && current.port !== next.port) {
    nativePort.postMessage({ type: 'SET_CONFIG', config: { port: next.port } });
  }

  // 悬浮宠物是独立进程，外观变化要经本机桥中转一次
  if (
    nativePort &&
    (current.petSize !== next.petSize ||
      current.petMotion !== next.petMotion ||
      current.petSkin !== next.petSkin)
  ) {
    try {
      nativePort.postMessage({
        type: 'PET_CONFIG',
        config: { petSize: next.petSize, petMotion: next.petMotion, petSkin: next.petSkin }
      });
    } catch {
    }
  }

  return next;
}

async function saveBridgeConfig(remoteConfig = {}) {
  const current = await getConfig();
  const next = normalizeConfig({
    ...current,
    token: remoteConfig.token || current.token,
    port: remoteConfig.port || current.port
  });
  await chrome.storage.local.set({ config: next });
}

async function getTasks() {
  const stored = await chrome.storage.local.get({ tasks: {} });
  return stored.tasks || {};
}

async function getHistory() {
  const stored = await chrome.storage.local.get({ history: [] });
  return Array.isArray(stored.history) ? stored.history : [];
}

async function saveTasks(tasks) {
  await chrome.storage.local.set({ tasks });
}

async function saveHistory(history) {
  await chrome.storage.local.set({ history: trimHistory(history) });
}

async function broadcast(type, payload = {}) {
  try {
    await chrome.runtime.sendMessage({ type, ...payload });
  } catch {
  }
}

function explainNativeError(detail) {
  const message = String(detail || '');
  if (/not found/i.test(message)) {
    return '未找到 Native Messaging Host。请点下方「查看安装引导」，安装后重启 Chrome 再试。';
  }
  if (/invalid|exited|crash|terminated/i.test(message)) {
    return `本机桥启动后立即退出。请检查 Node.js 环境和安装脚本。${message ? ` 原始错误：${message}` : ''}`;
  }
  return message || '本机桥连接失败，请检查 Native Messaging Host 是否已安装。';
}

function connectBridge({ userInitiated = false } = {}) {
  if (nativePort) return Promise.resolve(true);

  return (async () => {
    const config = await getConfig();
    if (!config.bridgeEnabled && !userInitiated) return false;

    intentionalDisconnect = false;
    connection.error = '';
    await ensureOffscreen();

    return new Promise((resolve) => {
      let settled = false;
      const finish = async (result) => {
        if (settled) return;
        settled = true;
        await broadcast('CONNECTION_CHANGED', connection);
        resolve(result);
      };

      try {
        const port = chrome.runtime.connectNative(HOST_NAME);
        nativePort = port;
        connection.connected = true;

        port.onMessage.addListener((message) => {
          handleNativeMessage(message)
            .catch((error) => {
              connection.error = error.message || String(error);
              broadcast('CONNECTION_CHANGED', connection);
            })
            .finally(() => {
              if (message?.type === 'CONFIG') finish(true);
            });
        });

        port.onDisconnect.addListener(() => {
          const detail = chrome.runtime.lastError?.message || '';
          nativePort = null;
          petOpen = false;
          connection.connected = false;
          if (!intentionalDisconnect) {
            connection.error = explainNativeError(detail);
          } else {
            connection.error = '';
            setTimeout(() => {
              intentionalDisconnect = false;
            }, 200);
          }
          finish(false);
        });

        port.postMessage({ type: 'HELLO' });
        setTimeout(() => finish(connection.connected), 1500);
      } catch (error) {
        nativePort = null;
        connection.connected = false;
        connection.error = explainNativeError(error.message || String(error));
        finish(false);
      }
    });
  })();
}

async function disconnectBridge() {
  await setConfig({ bridgeEnabled: false });
  intentionalDisconnect = true;
  if (nativePort) {
    try {
      nativePort.postMessage({ type: 'STOP' });
    } catch {
    }
    setTimeout(() => {
      try {
        nativePort?.disconnect();
      } catch {
      }
      nativePort = null;
    }, 120);
  }

  connection.connected = false;
  connection.error = '';
  petOpen = false;
  await broadcast('CONNECTION_CHANGED', connection);
}

async function handleNativeMessage(message) {
  if (!message || typeof message !== 'object') return;

  switch (message.type) {
    case 'CONFIG':
      await saveBridgeConfig(message.config);
      await broadcast('CONFIG_UPDATED', message.config);
      if (nativePort) {
        try {
          nativePort.postMessage({ type: 'TOOL_HUD', hud: getLastHud() || {} });
        } catch {
        }
      }
      break;
    case 'TASK_EVENT':
      await handleTaskEvent(message.payload);
      break;
    case 'STOPPED':
      connection.connected = false;
      await broadcast('CONNECTION_CHANGED', connection);
      break;
    case 'PET_STATUS':
      petOpen = Boolean(message.open);
      if (!petOpen && message.error) {
        connection.error = message.error;
        await broadcast('CONNECTION_CHANGED', connection);
        // 原生悬浮窗没起来时，退回扩展内置宠物窗口，保证有反馈
        try {
          await openBuiltInPet();
          await broadcast('PET_STATUS_CHANGED', { open: true });
        } catch {
        }
        break;
      }
      await broadcast('PET_STATUS_CHANGED', { open: petOpen });
      break;
    case 'PONG':
      break;
    case 'ERROR':
      connection.error = message.message || '本机桥报错';
      await broadcast('CONNECTION_CHANGED', connection);
      break;
    default:
      break;
  }
}

async function handleTaskEvent(input) {
  if (!input || typeof input !== 'object') return;
  touchActivity().catch(() => {});
  if (!SUPPORTED_STATES.has(input.state)) return;

  const tasks = await getTasks();
  const history = await getHistory();
  const config = await getConfig();
  const ts = normalizeTs(input.ts);
  const existing = tasks[input.taskId];

  const activity = typeof input.activity === 'string' && SUPPORTED_ACTIVITIES.has(input.activity)
    ? input.activity
    : '';

  if (existing && ts < existing.ts) {
    return;
  }

  if (existing && ts === existing.ts && existing.state === input.state && existing.message === input.message && (existing.activity || '') === activity) {
    return;
  }

  if (input.state === 'idle') {
    if (existing) {
      delete tasks[input.taskId];
      await saveTasks(tasks);
    }
    await refreshIndicators(tasks);
    await updateIconForState('idle', tasks);
    await notifyPet('idle');
    await broadcast('STATE_UPDATED', { task: { ...input, state: 'idle' }, tasks, history });
    return;
  }

  const startedAt = existing?.startedAt || ts;
  const terminal = input.state === 'success' || input.state === 'error';
  const endedAt = terminal ? ts : null;
  const task = {
    taskId: input.taskId,
    source: input.source || 'unknown',
    state: input.state,
    label: input.label || '',
    prop: input.prop || existing?.prop || '',
    activity,
    title: input.title || '未命名任务',
    message: input.message || '',
    progress: typeof input.progress === 'number' ? input.progress : existing?.progress ?? null,
    level: input.level === 'urgent' ? 'urgent' : 'normal',
    ts,
    receivedAt: Math.floor(Date.now() / 1000),
    startedAt,
    endedAt,
    duration: endedAt ? Math.max(0, endedAt - startedAt) : null
  };

  tasks[task.taskId] = task;
  await saveTasks(tasks);

  const record = {
    taskId: task.taskId,
    source: task.source,
    title: task.title,
    state: task.state,
    message: task.message,
    activity: task.activity || '',
    level: task.level,
    ts: task.ts,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    duration: task.duration,
    durationText: task.duration === null ? '进行中' : formatDuration(task.duration)
  };

  const nextHistory = [record, ...history.filter((item) => item?.taskId !== task.taskId)].slice(0, HISTORY_LIMIT);
  await saveHistory(nextHistory);

  await refreshIndicators(tasks);
  await updateIconForState(task.state, tasks);
  await notifyPet(task.state, { label: task.label, progress: task.progress, prop: task.prop, activity: task.activity });

  if (shouldNotify(config, task.state, task.level)) {
    await createNotification(task);
  }

  if (shouldPlaySound(config, task.state, task.level)) {
    await playSound(config.volume, task.state);
  }

  await broadcast('STATE_UPDATED', { task, tasks, history: nextHistory });
}

async function refreshIndicators(tasks) {
  const waiting = badgeCount(tasks);
  const active = activeCount(tasks);
  const pomo = await getToolState('pomodoro', { status: 'idle', endsAt: 0 });
  const focusing = pomo.status === 'focus' && pomo.endsAt > Date.now();
  const remain = focusing ? Math.max(1, Math.ceil((pomo.endsAt - Date.now()) / 60000)) : 0;

  const text = waiting > 0
    ? String(waiting)
    : focusing
      ? String(remain)
      : active > 0 ? String(active) : '';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({
    color: waiting > 0 ? '#c85a4f' : focusing ? '#6258e8' : active > 0 ? '#d96f31' : '#d98553'
  });
}

function buildIconImageData(state) {
  if (typeof OffscreenCanvas === 'undefined') return null;

  const size = 128;
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext('2d');
  if (!context) return null;

  const color = ICON_COLORS[state] || ICON_COLORS.idle;
  context.clearRect(0, 0, size, size);
  context.beginPath();
  context.arc(64, 64, 58, 0, Math.PI * 2);
  context.fillStyle = color;
  context.fill();

  context.fillStyle = '#ffffff';
  context.strokeStyle = '#ffffff';
  context.lineWidth = 10;
  context.lineCap = 'round';
  context.lineJoin = 'round';

  if (state === 'thinking') {
    for (const x of [42, 64, 86]) {
      context.beginPath();
      context.arc(x, 66, 7, 0, Math.PI * 2);
      context.fill();
    }
  } else if (state === 'running') {
    context.fillRect(38, 62, 10, 30);
    context.fillRect(58, 48, 10, 44);
    context.fillRect(78, 38, 10, 54);
  } else if (state === 'success') {
    context.beginPath();
    context.moveTo(42, 66);
    context.lineTo(58, 82);
    context.lineTo(88, 48);
    context.stroke();
  } else if (state === 'waiting' || state === 'error') {
    context.beginPath();
    context.arc(64, 43, 6, 0, Math.PI * 2);
    context.fill();
    context.lineWidth = 10;
    context.beginPath();
    context.moveTo(64, 58);
    context.lineTo(64, 92);
    context.stroke();
  } else {
    context.beginPath();
    context.arc(51, 68, 6, 0, Math.PI * 2);
    context.fill();
    context.beginPath();
    context.arc(77, 68, 6, 0, Math.PI * 2);
    context.fill();
    context.lineWidth = 6;
    context.beginPath();
    context.arc(64, 72, 16, 0.2 * Math.PI, 0.8 * Math.PI);
    context.stroke();
  }

  return context.getImageData(0, 0, size, size);
}

async function setActionIcon(state) {
  const imageData = buildIconImageData(state);
  if (imageData) {
    try {
      await chrome.action.setIcon({ imageData: { 128: imageData } });
      return;
    } catch {
    }
  }

  await chrome.action.setIcon({ path: ICONS[state] || ICONS.idle }).catch(() => {});
}

async function updateIconForState(state, tasks) {
  if (state === 'success' || state === 'error') {
    await setActionIcon(state);
    await chrome.alarms.clear(iconAlarmName);
    await chrome.alarms.create(iconAlarmName, { when: Date.now() + 3000 });
    return;
  }

  await setActionIcon(dominantState(tasks));
  await chrome.alarms.clear(iconAlarmName);
}

async function notifyPet(state, extra = {}) {
  try {
    await chrome.runtime.sendMessage({
      type: 'PET_STATE',
      state,
      label: extra.label || '',
      progress: Number.isFinite(extra.progress) ? extra.progress : undefined,
      prop: extra.prop || '',
      activity: extra.activity || ''
    });
  } catch {
  }
}

async function createNotification(task) {
  const id = `aipets-${task.taskId}-${task.ts}-${Math.random().toString(36).slice(2, 6)}`;
  notificationTasks.set(id, task.taskId);
  if (notificationTasks.size > 100) {
    const firstKey = notificationTasks.keys().next().value;
    notificationTasks.delete(firstKey);
  }

  const notification = {
    type: 'basic',
    iconUrl: 'assets/notification.svg',
    title: `${sourceLabel(task.source)} · ${task.title}`,
    message: task.message || `${stateLabel(task.state)}：${task.title}`,
    priority: task.level === 'urgent' || task.state !== 'success' ? 2 : 1,
    buttons: [{ title: '打开任务' }]
  };

  try {
    await chrome.notifications.create(id, notification);
  } catch {
    await chrome.notifications.create(id, { ...notification, iconUrl: 'assets/icon-error.svg' }).catch(() => {});
  }
}

async function createToolNotification(payload = {}) {
  const id = payload.id || `aipets-tool-${Date.now()}`;
  const buttons = (payload.buttons || []).slice(0, 2);
  toolNotifications.set(id, {
    tool: payload.tool,
    action: payload.action,
    commands: buttons.map((button) => button?.command || null)
  });
  if (toolNotifications.size > 50) {
    const first = toolNotifications.keys().next().value;
    toolNotifications.delete(first);
  }
  const notification = {
    type: 'basic',
    iconUrl: 'assets/notification.svg',
    title: payload.title || '噼里啪啦',
    message: payload.message || '',
    priority: 2,
    buttons: buttons.map(({ title }) => ({ title }))
  };
  try {
    await chrome.notifications.create(id, notification);
  } catch {
    await chrome.notifications.create(id, { ...notification, iconUrl: 'assets/icon-error.svg' }).catch(() => {});
  }
}

function openHistory(taskId) {
  const hash = taskId ? `#${encodeURIComponent(taskId)}` : '';
  chrome.tabs.create({ url: chrome.runtime.getURL(`history/history.html${hash}`) }).catch(() => {});
}

async function ensureOffscreen() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (contexts.length > 0) return;
  }

  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: '播放噼里啪啦任务提醒音'
    });
  } catch {
  }
}

async function playSound(volume, state) {
  await ensureOffscreen();
  try {
    await chrome.runtime.sendMessage({ type: 'PLAY_SOUND', volume, state });
  } catch {
  }
}

let nativeOverlaySupportedCache = null;

// 原生置顶浮窗支持 macOS（overlay/）与 Windows（overlay/win，Electron）；Linux 回退到扩展内置宠物窗口
async function isNativeOverlaySupported() {
  if (nativeOverlaySupportedCache !== null) return nativeOverlaySupportedCache;
  try {
    const info = await chrome.runtime.getPlatformInfo();
    nativeOverlaySupportedCache = info?.os === 'mac' || info?.os === 'win';
  } catch {
    nativeOverlaySupportedCache = false;
  }
  return nativeOverlaySupportedCache;
}

async function applyPetWindowSize(config) {
  if (!config?.petWindowId) return;
  let area = null;
  try {
    const displays = await chrome.system.display.getInfo();
    area = displays[0]?.workArea || null;
  } catch {
  }
  const dim = petWindowDims(config.petSize, area);
  try {
    const current = await chrome.windows.get(config.petWindowId);
    const update = { width: dim.width, height: dim.height };
    // 保持右下角不动，避免放大时宠物跳走
    if (Number.isFinite(current.left)) update.left = Math.max(area ? area.left : 0, current.left + current.width - dim.width);
    if (Number.isFinite(current.top)) update.top = Math.max(area ? area.top : 0, current.top + current.height - dim.height);
    await chrome.windows.update(config.petWindowId, update);
  } catch {
  }
}

async function openBuiltInPet() {
  const config = await getConfig();

  if (config.petWindowId) {
    try {
      const existing = await chrome.windows.get(config.petWindowId);
      await chrome.windows.update(existing.id, { focused: true });
      return existing.id;
    } catch {
      await setConfig({ petWindowId: null });
    }
  }

  // 内置宠物窗口按当前百分比开，给放大后的宠物留够空间
  let area = null;
  try {
    const displays = await chrome.system.display.getInfo();
    area = displays[0]?.workArea || null;
  } catch {
  }

  const dim = petWindowDims(config.petSize, area);
  const createData = {
    url: chrome.runtime.getURL('pet/pet.html'),
    type: 'popup',
    width: dim.width,
    height: dim.height,
    focused: false
  };

  if (area) {
    createData.left = area.left + area.width - dim.width - 20;
    createData.top = area.top + area.height - dim.height - 20;
  }

  const window = await chrome.windows.create(createData);
  await setConfig({ petWindowId: window.id });
  petOpen = true;
  return window.id;
}

async function openPet() {
  if (nativePort && (await isNativeOverlaySupported())) {
    petOpen = true;
    nativePort.postMessage({ type: 'OPEN_PET', state: await currentPetState() });
    return 'native-overlay';
  }

  return openBuiltInPet();
}

async function closePet() {
  if (nativePort && (await isNativeOverlaySupported())) {
    nativePort.postMessage({ type: 'CLOSE_PET' });
  }
  petOpen = false;

  const config = await getConfig();
  if (config.petWindowId) {
    await chrome.windows.remove(config.petWindowId).catch(() => {});
    await setConfig({ petWindowId: null });
  }
}

async function currentPetState() {
  const tasks = await getTasks();
  return dominantState(tasks);
}

/* 当前最该展示的任务：等确认 > 执行 > 思考，用来给宠物带进度和道具 */
async function currentPetTask() {
  const map = await getTasks();
  const state = dominantState(map);
  const hit = Object.values(map)
    .filter((task) => task?.state === state)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
  return hit || null;
}

async function handleExtensionMessage(message) {
  if (!message || typeof message !== 'object') {
    return { ok: false, error: '空消息' };
  }

  switch (message.type) {
    case 'GET_STATE': {
      const [config, tasks, history, tools] = await Promise.all([
        getConfig(),
        getTasks(),
        getHistory(),
        getToolsSnapshot()
      ]);
      return {
        ok: true,
        config,
        tasks: Object.values(tasks).sort((a, b) => b.ts - a.ts),
        history,
        tools,
        connection,
        petOpen,
        extensionId: chrome.runtime.id
      };
    }

    case 'TOGGLE_BRIDGE': {
      if (connection.connected || nativePort) {
        await disconnectBridge();
      } else {
        const enabled = await setConfig({ bridgeEnabled: true });
        const connected = await connectBridge({ userInitiated: true });
        if (!connected) {
          return { ok: false, error: connection.error || '无法连接本机桥，请确认 Native Host 已安装' };
        }
        return { ok: true, connected, config: enabled };
      }
      return { ok: true, connected: false };
    }

    case 'UPDATE_CONFIG': {
      const next = await setConfig(message.config || {});
      await broadcast('CONFIG_UPDATED', { config: next });
      await applyPetWindowSize(next);
      return { ok: true, config: next };
    }

    case 'TEST_NOTIFICATION': {
      const ts = Math.floor(Date.now() / 1000);
      await handleTaskEvent({
        taskId: `test-${Date.now()}`,
        source: 'test',
        state: 'waiting',
        title: '测试提醒',
        message: '噼里啪啦正在测试提醒链路',
        level: 'normal',
        ts
      });
      return { ok: true };
    }

    case 'OPEN_PET': {
      // 先把外观配置推给本机桥，悬浮窗启动时才能按正确档位开窗
      const current = await getConfig();
      if (nativePort) {
        try {
          nativePort.postMessage({
            type: 'PET_CONFIG',
            config: {
              petSize: current.petSize,
              petMotion: current.petMotion,
              petSkin: current.petSkin
            }
          });
        } catch {
        }
      }
      const windowId = await openPet();
      return { ok: true, windowId };
    }

    case 'CLOSE_PET': {
      await closePet();
      return { ok: true };
    }

    case 'GET_PET_STATE': {
      const [state, task, config] = await Promise.all([currentPetState(), currentPetTask(), getConfig()]);
      return {
        ok: true,
        state,
        connected: connection.connected,
        label: task?.label || '',
        progress: typeof task?.progress === 'number' ? task.progress : undefined,
        prop: task?.prop || '',
        activity: task?.activity || '',
        config,
        hud: getLastHud()
      };
    }

    case 'TOOL_COMMAND': {
      touchActivity().catch(() => {});
      const result = await runToolCommand(message.tool, message.command, message.payload);
      await refreshHud();
      await broadcast('TOOL_STATE_UPDATED', { tool: message.tool });
      return result;
    }

    case 'TOOL_CONFIG': {
      const result = await updateToolConfig(message.tool, message.config || {});
      await broadcast('TOOL_STATE_UPDATED', { tool: message.tool });
      return result;
    }

    case 'CLEAR_HISTORY': {
      await saveHistory([]);
      await broadcast('STATE_UPDATED', { history: [] });
      return { ok: true };
    }

    case 'DELETE_HISTORY_ITEM': {
      const history = await getHistory();
      const next = history.filter((item) => item?.taskId !== message.taskId);
      await saveHistory(next);
      await broadcast('STATE_UPDATED', { history: next });
      return { ok: true };
    }

    case 'PING':
      if (nativePort) nativePort.postMessage({ type: 'PING' });
      return { ok: true, connected: connection.connected };

    case 'OFFSCREEN_HEARTBEAT':
      if (nativePort) {
        try {
          nativePort.postMessage({ type: 'PING' });
        } catch {
        }
      }
      return { ok: true, connected: connection.connected };

    default:
      return { ok: false, error: `未知消息：${message.type || '空'}` };
  }
}

/* service worker 每次唤醒都补算一次：番茄是否到点、微休息是否该续、夜间检查是否漏了 */
initTools().catch((error) => console.warn('[tools] 初始化失败', error));
