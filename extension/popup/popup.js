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
