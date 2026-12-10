import { activeCount, badgeCount } from '../shared.js';

const elements = {
  connectionStatus: document.querySelector('#connectionStatus'),
  bridgeHint: document.querySelector('#bridgeHint'),
  toggleBridge: document.querySelector('#toggleBridge'),
  errorBox: document.querySelector('#errorBox'),
  tokenValue: document.querySelector('#tokenValue'),
  copyToken: document.querySelector('#copyToken'),
  openPet: document.querySelector('#openPet'),
  testNotification: document.querySelector('#testNotification'),
  openHistory: document.querySelector('#openHistory'),
  stateSummary: document.querySelector('#stateSummary'),
  sizeRange: document.querySelector('#sizeRange'),
  sizeValue: document.querySelector('#sizeValue'),
  sizePresets: document.querySelector('#sizePresets'),
  motionGroup: document.querySelector('#motionGroup'),
  skinGroup: document.querySelector('#skinGroup'),
  bondText: document.querySelector('#bondText'),
  guideToggle: document.querySelector('#guideToggle'),
  setupGuide: document.querySelector('#setupGuide'),
  extensionId: document.querySelector('#extensionId'),
  installCommand: document.querySelector('#installCommand'),
  copyExtensionId: document.querySelector('#copyExtensionId'),
  copyInstallCommand: document.querySelector('#copyInstallCommand')
};

const extensionId = chrome.runtime.id;
const installCommand = `npm run install:host -- ${extensionId}`;
elements.extensionId.textContent = extensionId;
elements.extensionId.title = extensionId;
elements.installCommand.textContent = installCommand;
elements.installCommand.title = installCommand;

let petOpen = false;

function markSegment(group, attribute, value) {
  if (!group) return;
  for (const button of group.querySelectorAll('button')) {
    button.classList.toggle('on', button.dataset[attribute] === value);
  }
}

/* 尺寸是百分比连续值：100 = 现在的大小，最大 300 */
const SIZE_MIN = 100;
const SIZE_MAX = 300;
const SIZE_STEP = 5;

function normalizeSize(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return SIZE_MIN;
  const clamped = Math.min(SIZE_MAX, Math.max(SIZE_MIN, numeric));
  return Math.round(clamped / SIZE_STEP) * SIZE_STEP;
}

function renderSize(value) {
  const percent = normalizeSize(value);
  if (elements.sizeRange) {
    if (document.activeElement !== elements.sizeRange) {
      elements.sizeRange.value = String(percent);
    }
    const fill = ((percent - SIZE_MIN) / (SIZE_MAX - SIZE_MIN)) * 100;
    elements.sizeRange.style.setProperty('--size-fill', `${fill}%`);
  }
  if (elements.sizeValue) elements.sizeValue.textContent = `${percent}%`;
  if (elements.sizePresets) {
    for (const button of elements.sizePresets.querySelectorAll('button')) {
      button.classList.toggle('on', Number(button.dataset.size) === percent);
    }
  }
}

/* 拖滑块时轻量节流，边拖边让悬浮窗跟着变 */
let sizeCommitTimer = null;
function commitSize(value) {
  const percent = normalizeSize(value);
  renderSize(percent);
  clearTimeout(sizeCommitTimer);
  sizeCommitTimer = setTimeout(async () => {
    await send({ type: 'UPDATE_CONFIG', config: { petSize: percent } });
    await refresh();
  }, 110);
}

/* 摸头次数存在 pet 页的 localStorage 里，popup 同源可直接读 */
function renderBond() {
  if (!elements.bondText) return;
  let pats = 0;
  try {
    pats = Number(localStorage.getItem('aipets.pats')) || 0;
  } catch {
    pats = 0;
  }
  if (pats <= 0) {
    elements.bondText.textContent = '亲密度：还没摸过头，去点点它的脑袋';
    return;
  }
  const label = pats >= 50 ? '黏人' : pats >= 20 ? '亲密' : pats >= 5 ? '熟悉' : '陌生';
  elements.bondText.textContent = `亲密度：摸头 ${pats} 次 · ${label}`;
}

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, resolve);
  });
}

function setBusy(button, busy, text) {
  button.disabled = busy;
  if (text) button.textContent = text;
}

function setGuideOpen(open) {
  elements.setupGuide.hidden = !open;
  elements.guideToggle.textContent = open ? '收起安装引导' : '首次使用？查看安装引导';
}

function render(state) {
  const connected = Boolean(state?.connection?.connected);
  const error = state?.connection?.error || '';

  petOpen = Boolean(state?.petOpen);
  elements.connectionStatus.textContent = connected ? '已连接' : '未连接';
  elements.connectionStatus.className = `status ${connected ? 'on' : 'off'}`;
  elements.toggleBridge.textContent = connected ? '断开本机桥' : '启动本机桥';
  elements.openPet.textContent = petOpen ? '关闭噼里啪啦' : '打开噼里啪啦';
  elements.bridgeHint.textContent = connected
    ? '本机桥正在运行，通用通知 skill 和 Workbuddy 都可以上报任务状态。'
    : '点击启动后，Chrome 会拉起本机桥并连接扩展。若提示未安装，请展开下方安装引导。';

  elements.tokenValue.value = state?.config?.token || '';
  markSegment(elements.motionGroup, 'motion', state?.config?.petMotion || 'normal');
  markSegment(elements.skinGroup, 'skin', state?.config?.petSkin || 'default');
  renderSize(state?.config?.petSize ?? 100);
  renderBond();
  elements.errorBox.hidden = !error;
  elements.errorBox.textContent = error;
  if (/Native Messaging Host|未找到|启动后立即退出|安装脚本|Node.js/i.test(error)) {
    setGuideOpen(true);
  }

  const tasks = state?.tasks || [];
  const taskMap = tasks.reduce((acc, task) => {
    acc[task.taskId] = task;
    return acc;
  }, {});
  const pending = badgeCount(taskMap);
  const active = activeCount(taskMap);

  if (pending > 0) {
    elements.stateSummary.textContent = `有 ${pending} 个任务等待确认，${Math.max(0, active - pending)} 个进行中。`;
  } else if (active > 0) {
    elements.stateSummary.textContent = `当前有 ${active} 个任务在思考或执行中。`;
  } else if (tasks.length > 0) {
    elements.stateSummary.textContent = `最近记录：${tasks[0].title || '未命名任务'}。`;
  } else {
    elements.stateSummary.textContent = '当前没有进行中的任务。';
  }
}

async function refresh() {
  const response = await send({ type: 'GET_STATE' });
  if (response?.ok) render(response);
}

async function flash(button, text = '已复制') {
  const original = button.textContent;
  button.textContent = text;
  await new Promise((resolve) => setTimeout(resolve, 900));
  button.textContent = original;
}

elements.toggleBridge.addEventListener('click', async () => {
  setBusy(elements.toggleBridge, true, '处理中...');
  const response = await send({ type: 'TOGGLE_BRIDGE' });
  if (response && !response.ok) {
    elements.errorBox.hidden = false;
    elements.errorBox.textContent = response.error || '连接失败';
  }
  await refresh();
  setBusy(elements.toggleBridge, false);
});

elements.copyToken.addEventListener('click', async () => {
  const token = elements.tokenValue.value.trim();
  if (!token) return;
  await navigator.clipboard.writeText(token);
  await flash(elements.copyToken);
});

elements.guideToggle.addEventListener('click', () => {
  setGuideOpen(elements.setupGuide.hidden);
});

elements.copyExtensionId.addEventListener('click', async () => {
  await navigator.clipboard.writeText(extensionId);
  await flash(elements.copyExtensionId);
});

elements.copyInstallCommand.addEventListener('click', async () => {
  await navigator.clipboard.writeText(installCommand);
  await flash(elements.copyInstallCommand);
});

elements.openPet.addEventListener('click', async () => {
  const wasOpen = petOpen;
  const response = await send({ type: wasOpen ? 'CLOSE_PET' : 'OPEN_PET' });
  if (!response?.ok) {
    elements.errorBox.hidden = false;
    elements.errorBox.textContent = response?.error || '宠物操作失败';
    return;
  }

  if (wasOpen) {
    await refresh();
  } else {
    window.close();
  }
});

elements.testNotification.addEventListener('click', async () => {
  setBusy(elements.testNotification, true, '已触发');
  await send({ type: 'TEST_NOTIFICATION' });
  await new Promise((resolve) => setTimeout(resolve, 700));
  setBusy(elements.testNotification, false, '测试提醒');
});

elements.openHistory.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('history/history.html') });
});

async function changeConfig(event, datasetKey, configKey) {
  const button = event.target.closest(`button[data-${datasetKey}]`);
  if (!button) return;
  const value = button.dataset[datasetKey];
  await send({ type: 'UPDATE_CONFIG', config: { [configKey]: value } });
  await refresh();
}

elements.sizeRange?.addEventListener('input', () => commitSize(elements.sizeRange.value));
elements.sizeRange?.addEventListener('change', () => commitSize(elements.sizeRange.value));
elements.sizePresets?.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-size]');
  if (!button) return;
  commitSize(button.dataset.size);
});
elements.motionGroup?.addEventListener('click', (event) => changeConfig(event, 'motion', 'petMotion'));
elements.skinGroup?.addEventListener('click', (event) => changeConfig(event, 'skin', 'petSkin'));

chrome.runtime.onMessage.addListener((message) => {
  if (
    message?.type === 'CONNECTION_CHANGED'
    || message?.type === 'STATE_UPDATED'
    || message?.type === 'CONFIG_UPDATED'
    || message?.type === 'PET_STATUS_CHANGED'
  ) {
    refresh();
  }
});

refresh();
