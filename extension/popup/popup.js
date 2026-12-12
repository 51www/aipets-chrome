import { activeCount, badgeCount } from '../shared.js';

const elements = {
  connectionStatus: document.querySelector('#connectionStatus'),
  dndBtn: document.querySelector('#dndBtn'),
  bridgeBadge: document.querySelector('#bridgeBadge'),
  bridgeBanner: document.querySelector('#bridgeBanner'),
  bannerConnect: document.querySelector('#bannerConnect'),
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
  petThumb: document.querySelector('#petThumb'),
  petName: document.querySelector('#petName'),
  toolList: document.querySelector('#toolList'),
  moreTools: document.querySelector('#moreTools'),
  guideToggle: document.querySelector('#guideToggle'),
  setupGuide: document.querySelector('#setupGuide'),
  extensionId: document.querySelector('#extensionId'),
  installCommand: document.querySelector('#installCommand'),
  copyExtensionId: document.querySelector('#copyExtensionId'),
  copyInstallCommand: document.querySelector('#copyInstallCommand'),
  pageNow: document.querySelector('#pageNow'),
  pageSettings: document.querySelector('#pageSettings'),
  tabNow: document.querySelector('#tabNow'),
  tabSettings: document.querySelector('#tabSettings'),
  nowBar: document.querySelector('#nowBar'),
  nowLabel: document.querySelector('#nowLabel'),
  nowTime: document.querySelector('#nowTime'),
  nowSub: document.querySelector('#nowSub'),
  nowProgress: document.querySelector('#nowProgress'),
  nowPause: document.querySelector('#nowPause'),
  nowStop: document.querySelector('#nowStop')
};

const extensionId = chrome.runtime.id;
const installCommand = `npm run install:host -- ${extensionId}`;
elements.extensionId.textContent = extensionId;
elements.extensionId.title = extensionId;
elements.installCommand.textContent = installCommand;
elements.installCommand.title = installCommand;

const PINNED_TOOLS = ['pomodoro', 'microbreak', 'nightwrap'];
const TOOL_ORDER = [...PINNED_TOOLS, 'water', 'stretch', 'shutdown'];

let petOpen = false;
let appConfig = {};
let toolSnapshot = null;
let openTool = null;
let customRanges = new Map();
let showMoreTools = false;
let toolClockTimer = null;
let activeTab = 'now';

/* ---------- 分页 ---------- */

function switchTab(tab) {
  activeTab = tab === 'settings' ? 'settings' : 'now';
  elements.pageNow.hidden = activeTab !== 'now';
  elements.pageSettings.hidden = activeTab !== 'settings';
  for (const button of [elements.tabNow, elements.tabSettings]) {
    const on = button.dataset.tab === activeTab;
    button.classList.toggle('on', on);
    button.setAttribute('aria-selected', String(on));
  }
}

elements.tabNow.addEventListener('click', () => switchTab('now'));
elements.tabSettings.addEventListener('click', () => switchTab('settings'));

elements.dndBtn?.addEventListener('click', async () => {
  const active = Number(appConfig?.toolDndUntil) > Date.now();
  const until = active ? 0 : Date.now() + 60 * 60000;
  await send({ type: 'UPDATE_CONFIG', config: { toolDndUntil: until } });
  await refresh();
});

elements.moreTools?.addEventListener('click', () => {
  showMoreTools = !showMoreTools;
  renderTools(toolSnapshot);
});

/* ---------- 基础 ---------- */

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
    elements.bondText.textContent = '还没摸过头';
    return;
  }
  const label = pats >= 50 ? '黏人' : pats >= 20 ? '亲密' : pats >= 5 ? '熟悉' : '陌生';
  elements.bondText.textContent = `摸头 ${pats} 次 · ${label}`;
}

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, resolve);
  });
}

function showError(text) {
  elements.errorBox.hidden = false;
  elements.errorBox.textContent = text;
}

function setBusy(button, busy, text) {
  if (!button) return;
  button.disabled = busy;
  if (text) button.textContent = text;
}

function setGuideOpen(open) {
  elements.setupGuide.hidden = !open;
  elements.guideToggle.textContent = open ? '收起引导' : '安装引导';
}

/* ---------- 渲染 ---------- */

function renderDnd(config) {
  if (!elements.dndBtn) return;
  const until = Number(config?.toolDndUntil) || 0;
  const left = until - Date.now();
  const on = left > 0;
  elements.dndBtn.classList.toggle('on', on);
  elements.dndBtn.textContent = on ? `免打扰 ${Math.ceil(left / 60000)}m` : '免打扰';
  elements.dndBtn.title = on ? '点击关闭免打扰' : '免打扰 1 小时';
}

function renderPet(config) {
  const skin = config?.petSkin === 'knight' ? 'knight' : 'default';
  markSegment(elements.skinGroup, 'skin', skin);
  markSegment(elements.motionGroup, 'motion', config?.petMotion || 'normal');
  elements.petName.textContent = skin === 'knight' ? '墨蓝剑客' : '蜜桃水豚';
  elements.petThumb.src = skin === 'knight'
    ? '../pet/assets/hero-idle.webp'
    : '../pet/assets/pet-capybara.png';
  renderSize(config?.petSize ?? 100);
  renderBond();
}

function render(state) {
  const connected = Boolean(state?.connection?.connected);
  const error = state?.connection?.error || '';

  petOpen = Boolean(state?.petOpen);
  elements.connectionStatus.textContent = connected ? '已连接' : '未连接';
  elements.connectionStatus.className = `conn ${connected ? 'on' : 'off'}`;
  elements.bridgeBadge.textContent = connected ? '已连接' : '未连接';
  elements.bridgeBanner.hidden = connected;
  elements.toggleBridge.textContent = connected ? '断开本机桥' : '启动本机桥';
  elements.toggleBridge.className = connected ? 'ghost' : 'primary';
  elements.openPet.textContent = petOpen ? '收起' : '显示';
  elements.bridgeHint.textContent = connected
    ? '已连接，任务状态和工具提醒都能送到宠物。'
    : '启动后 Chrome 会拉起本机桥。第一次使用请展开安装引导。';

  appConfig = state?.config || {};
  elements.tokenValue.value = appConfig.token || '';
  renderPet(appConfig);
  renderDnd(appConfig);

  toolSnapshot = state?.tools || null;
  renderTools(toolSnapshot);
  renderNowBar();

  elements.errorBox.hidden = !error;
  elements.errorBox.textContent = error;
  if (/Native Messaging Host|未找到|启动后立即退出|安装脚本|Node\.js/i.test(error)) {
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

/* ---------- 本机桥 ---------- */

async function toggleBridge() {
  setBusy(elements.toggleBridge, true, '处理中…');
  setBusy(elements.bannerConnect, true, '连接中');
  const response = await send({ type: 'TOGGLE_BRIDGE' });
  if (response && !response.ok) {
    showError(response.error || '连接失败');
  }
  await refresh();
  setBusy(elements.toggleBridge, false);
  setBusy(elements.bannerConnect, false, '启动');
}

elements.toggleBridge.addEventListener('click', toggleBridge);
elements.bannerConnect.addEventListener('click', toggleBridge);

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

/* ---------- 宠物操作 ---------- */

elements.openPet.addEventListener('click', async () => {
  const wasOpen = petOpen;
  const response = await send({ type: wasOpen ? 'CLOSE_PET' : 'OPEN_PET' });
  if (!response?.ok) {
    showError(response?.error || '宠物操作失败');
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
  markSegment(button.parentElement, datasetKey, value);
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

/* ---------- 工具 ---------- */


function toolClockText(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgNode(html) {
  const span = document.createElement('span');
  span.innerHTML = html;
  return span.firstElementChild;
}

function makeSwitch(on, attributes = {}) {
  const button = makeEl('button', `switch${on ? ' on' : ''}`);
  button.type = 'button';
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', String(on));
  button.dataset.value = on ? '1' : '0';
  for (const [key, value] of Object.entries(attributes)) {
    button.dataset[key] = value;
  }
  button.append(makeEl('span'));
  return button;
}

function makeToggleRow(label, field, on, note) {
  const row = makeEl('div', 'set-line');
  row.append(makeEl('span', 'label', label));
  if (note) row.append(makeEl('span', 'note', note));
  const toggle = makeSwitch(on, { toggleField: field });
  toggle.setAttribute('aria-label', label);
  row.append(toggle);
  return row;
}

function makeNumberInput(field, value, min, max) {
  const input = document.createElement('input');
  input.type = 'number';
  input.className = 'num';
  input.min = String(min);
  input.max = String(max);
  input.value = String(value);
  input.dataset.field = field;
  return input;
}

function makeNumberRow(field, value) {
  const row = makeEl('div', 'set-line');
  row.append(makeEl('span', 'label', field.label || ''));
  row.append(makeNumberInput(field.key, value ?? field.min ?? 0, field.min ?? 0, field.max ?? 999));
  if (field.unit) row.append(makeEl('span', '', field.unit));
  return row;
}

function makeTimeRow(field, value) {
  const row = makeEl('div', 'set-line');
  row.append(makeEl('span', 'label', field.label || ''));
  const time = document.createElement('input');
  time.type = 'time';
  time.className = 'time';
  time.value = value || '00:00';
  time.dataset.field = field.key;
  row.append(time);
  return row;
}

function makeRangeRow(field, cfg, toolId) {
  const minKey = field.minKey;
  const maxKey = field.maxKey;
  const key = `${toolId}:${minKey}`;
  const presets = field.presets || [];
  const min = Number(cfg[minKey]);
  const max = Number(cfg[maxKey]);
  const matchesPreset = presets.some(([lo, hi]) => min === lo && max === hi);
  const showCustom = customRanges.get(key) || !matchesPreset;
  const fragment = document.createDocumentFragment();

  const row = makeEl('div', 'set-line');
  row.append(makeEl('span', 'label', field.label || ''));
  const chips = makeEl('div', 'chips');
  for (const [lo, hi] of presets) {
    const chip = makeEl('button', `chip${!showCustom && min === lo && max === hi ? ' on' : ''}`, `${lo}–${hi}`);
    chip.type = 'button';
    chip.dataset.rangePreset = '1';
    chip.dataset.minKey = minKey;
    chip.dataset.maxKey = maxKey;
    chip.dataset.min = String(lo);
    chip.dataset.max = String(hi);
    chips.append(chip);
  }
  const customChip = makeEl('button', `chip${showCustom ? ' on' : ''}`, '自定义');
  customChip.type = 'button';
  customChip.dataset.rangeCustom = `${minKey}|${maxKey}`;
  chips.append(customChip);
  row.append(chips);
  fragment.append(row);

  const customRow = makeEl('div', 'set-line');
  customRow.dataset.customRange = `${minKey}|${maxKey}`;
  customRow.hidden = !showCustom;
  customRow.append(makeNumberInput(minKey, min ?? field.min ?? 0, field.min ?? 0, field.max ?? 999));
  customRow.append(makeEl('span', '', '–'));
  customRow.append(makeNumberInput(maxKey, max ?? field.max ?? 0, field.min ?? 0, field.max ?? 999));
  if (field.unit) customRow.append(makeEl('span', '', field.unit));
  fragment.append(customRow);
  return fragment;
}

function buildToolSettings(desc) {
  const cfg = desc.config || {};
  const settings = makeEl('div', 'tool-settings');
  settings.hidden = openTool !== desc.id;

  for (const field of desc.fields || []) {
    if (field.type === 'toggle') {
      settings.append(makeToggleRow(field.label || field.key, field.key, cfg[field.key] !== false));
    } else if (field.type === 'number') {
      settings.append(makeNumberRow(field, cfg[field.key]));
    } else if (field.type === 'time') {
      settings.append(makeTimeRow(field, cfg[field.key]));
    } else if (field.type === 'rangePair') {
      settings.append(makeRangeRow(field, cfg, desc.id));
    }
  }
  return settings;
}

function toolSignature(desc) {
  return JSON.stringify({
    id: desc.id,
    enabled: desc.enabled,
    status: desc.status || '',
    primary: desc.primary || '',
    primaryText: desc.primaryText || '',
    config: desc.config || {},
    fields: desc.fields || []
  });
}

function buildToolCard(desc) {
  const item = makeEl('div', `tool-row${openTool === desc.id ? ' open' : ''}${desc.enabled ? '' : ' off'}`);
  item.dataset.tool = desc.id;
  item.dataset.toolSig = toolSignature(desc);

  const head = makeEl('div', 'tool-head');
  head.append(makeEl('span', 'tool-icon', desc.icon || '•'));
  head.append(makeEl('span', 'tool-name', desc.name || desc.id));
  const mainSwitch = makeSwitch(desc.enabled, { toolToggle: desc.id });
  mainSwitch.setAttribute('aria-label', `${desc.name || desc.id}开关`);
  head.append(mainSwitch);
  item.append(head);

  const status = makeEl('p', 'tool-status', desc.text || '');
  status.dataset.toolStatus = desc.id;
  item.append(status);

  const actions = makeEl('div', 'tool-actions');
  const runningPomodoro = desc.id === 'pomodoro' && desc.status && desc.status !== 'idle';
  if (desc.enabled && desc.primary && !runningPomodoro) {
    const primary = makeEl('button', `btn-sm ${desc.id === 'pomodoro' ? 'primary' : 'soft'}`, desc.primaryText || '开始');
    primary.type = 'button';
    primary.dataset.toolCommand = desc.primary;
    actions.append(primary);
  }
  if (desc.enabled && desc.id === 'microbreak' && desc.status !== 'eye') {
    const rest = makeEl('button', 'btn-sm soft', '现在歇一眼');
    rest.type = 'button';
    rest.dataset.toolCommand = 'rest-now';
    actions.append(rest);
  }
  if (desc.enabled && desc.id === 'nightwrap') {
    const check = makeEl('button', 'btn-sm soft', '检查一下');
    check.type = 'button';
    check.dataset.toolCommand = 'check';
    actions.append(check);
  }

  const adjust = makeEl('button', 'adjust', '调整');
  adjust.type = 'button';
  adjust.dataset.toolDetail = desc.id;
  adjust.setAttribute('aria-expanded', String(openTool === desc.id));
  adjust.append(svgNode('<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.8 5 6.8l3-3" /></svg>'));
  actions.append(adjust);
  item.append(actions);

  item.append(buildToolSettings(desc));
  return item;
}

function isToolVisible(desc) {
  if (showMoreTools) return true;
  if (PINNED_TOOLS.includes(desc.id)) return true;
  if (openTool === desc.id) return true;
  if (desc.id === 'stretch' && desc.status === 'stretch') return true;
  if (desc.id === 'shutdown' && desc.primary === 'complete') return true;
  return false;
}

function renderTools(tools) {
  if (!elements.toolList) return;
  const descriptions = [...(tools?.descriptions || [])].sort((a, b) => {
    const ai = TOOL_ORDER.indexOf(a.id);
    const bi = TOOL_ORDER.indexOf(b.id);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  if (openTool && !descriptions.some((desc) => desc.id === openTool)) openTool = null;

  const visible = descriptions.filter(isToolVisible);
  const hiddenCount = descriptions.length - visible.length;
  if (elements.moreTools) {
    elements.moreTools.hidden = hiddenCount <= 0 && !showMoreTools;
    elements.moreTools.textContent = showMoreTools ? '收起更多工具' : `更多工具 · ${hiddenCount} 个`;
  }

  const existing = new Map([...elements.toolList.children].map((node) => [node.dataset.tool, node]));
  const ordered = [];
  for (const desc of visible) {
    const sig = toolSignature(desc);
    let card = existing.get(desc.id);
    if (!card || card.dataset.toolSig !== sig) {
      const fresh = buildToolCard(desc);
      if (card) card.replaceWith(fresh);
      card = fresh;
    } else {
      const status = card.querySelector('[data-tool-status]');
      if (status) status.textContent = desc.text || '';
      const sw = card.querySelector('[data-tool-toggle]');
      if (sw) {
        sw.classList.toggle('on', Boolean(desc.enabled));
        sw.dataset.value = desc.enabled ? '1' : '0';
        sw.setAttribute('aria-checked', String(Boolean(desc.enabled)));
      }
    }
    ordered.push(card);
    existing.delete(desc.id);
  }
  for (const stale of existing.values()) stale.remove();
  const currentOrder = [...elements.toolList.children];
  if (ordered.length !== currentOrder.length || ordered.some((node, index) => node !== currentOrder[index])) {
    for (const node of ordered) elements.toolList.append(node);
  }
  updateToolStatus();
  if (!toolClockTimer) toolClockTimer = setInterval(updateToolStatus, 500);
}

/* 状态行里的倒计时在 popup 本地算，不用每秒向后台要一次 */
function updateToolStatus() {
  const runtime = toolSnapshot?.state || {};
  const pomo = runtime.pomodoro;
  if (pomo) {
    const node = elements.toolList?.querySelector('[data-tool-status="pomodoro"]');
    if (node) {
      if (pomo.status === 'focus') {
        node.textContent = `专注 ${toolClockText(pomo.endsAt - Date.now())} · 本次 ${pomo.durationMin} 分钟 · 今天第 ${(pomo.roundsToday || 0) + 1} 轮`;
      } else if (pomo.status === 'paused') {
        node.textContent = `已暂停 · 还剩 ${toolClockText(pomo.remainingMs)}`;
      } else if (pomo.status === 'break') {
        const eyeSec = toolSnapshot?.descriptions?.find((item) => item.id === 'microbreak')?.config?.eyeSec ?? 20;
        if (pomo.step === 'eye') node.textContent = `休息编排中 · 先远眺 ${eyeSec} 秒`;
        else if (pomo.step === 'stand') node.textContent = `起身 ${toolClockText(pomo.stepEndsAt - Date.now())} · 然后自由休息`;
        else node.textContent = `休息 ${toolClockText(pomo.endsAt - Date.now())} · 可以离开屏幕`;
      }
    }
  }

  const micro = runtime.microbreak;
  if (micro?.step === 'eye' && micro.stepEndsAt > Date.now()) {
    const node = elements.toolList?.querySelector('[data-tool-status="microbreak"]');
    if (node) node.textContent = `远眺 ${toolClockText(micro.stepEndsAt - Date.now())} · 看向 6 米外`;
  }

  const stretch = runtime.stretch;
  if (stretch?.step === 'stretch') {
    const node = elements.toolList?.querySelector('[data-tool-status="stretch"]');
    if (node) node.textContent = `拉伸 ${toolClockText(stretch.stepEndsAt - Date.now())} · 肩颈放松`;
  }

  const shutdown = runtime.shutdown;
  if (shutdown?.ritualEndsAt > Date.now()) {
    const node = elements.toolList?.querySelector('[data-tool-status="shutdown"]');
    if (node) node.textContent = `收尾中 · 还剩 ${toolClockText(shutdown.ritualEndsAt - Date.now())}`;
  }

  renderDnd(appConfig);
  renderNowBar();
}

/* ---------- 顶部运行条 ---------- */

function currentPomodoro() {
  return toolSnapshot?.state?.pomodoro || null;
}

function currentMicro() {
  return toolSnapshot?.state?.microbreak || null;
}

function renderNowBar() {
  if (!elements.nowBar) return;
  const pomo = currentPomodoro();
  const micro = currentMicro();
  const stretch = toolSnapshot?.state?.stretch || null;
  const now = Date.now();
  let bar = null;

  if (micro?.step === 'eye' && micro.stepEndsAt > now) {
    const total = micro.stepDurationMs || 20000;
    bar = {
      label: '远眺',
      time: toolClockText(micro.stepEndsAt - now),
      sub: '看向 6 米外，慢慢眨眨眼',
      progress: Math.max(0, Math.min(100, ((total - (micro.stepEndsAt - now)) / total) * 100)),
      pause: false,
      stop: false
    };
  } else if (stretch?.step === 'stretch' && stretch.stepEndsAt > now) {
    const total = stretch.stepDurationMs || 60000;
    bar = {
      label: '拉伸',
      time: toolClockText(stretch.stepEndsAt - now),
      sub: '下巴回收 → 肩胛后收 → 手腕伸展',
      progress: Math.max(0, Math.min(100, ((total - (stretch.stepEndsAt - now)) / total) * 100)),
      pause: false,
      stop: false
    };
  } else if (pomo?.status === 'focus') {
    const total = (pomo.durationMin || 0) * 60000;
    bar = {
      label: '专注',
      time: toolClockText(pomo.endsAt - now),
      sub: `本次 ${pomo.durationMin} 分钟 · 今天第 ${(pomo.roundsToday || 0) + 1} 轮`,
      progress: total > 0 ? Math.max(0, Math.min(100, ((total - (pomo.endsAt - now)) / total) * 100)) : 0,
      pause: true,
      paused: false,
      stop: true
    };
  } else if (pomo?.status === 'paused') {
    const total = (pomo.durationMin || 0) * 60000;
    bar = {
      label: '暂停',
      time: toolClockText(pomo.remainingMs),
      sub: `还剩 ${toolClockText(pomo.remainingMs)} · 继续或收掉这一轮`,
      progress: total > 0 ? Math.max(0, Math.min(100, (pomo.remainingMs / total) * 100)) : 0,
      pause: true,
      paused: true,
      stop: true
    };
  } else if (pomo?.status === 'break') {
    const endsAt = pomo.step && pomo.step !== 'free' ? pomo.stepEndsAt : pomo.endsAt;
    const total = pomo.step && pomo.step !== 'free'
      ? pomo.stepDurationMs || 0
      : Math.max(1, (pomo.endsAt || now) - (pomo.startedAt || now));
    const label = pomo.step === 'eye' ? '远眺' : pomo.step === 'stand' ? '起身' : '休息';
    const sub = pomo.step === 'eye'
      ? '看向 6 米外，慢慢眨眨眼'
      : pomo.step === 'stand'
        ? '站起来伸个懒腰，马上回来'
        : '喝水、走动，别刷手机';
    bar = {
      label,
      time: toolClockText(endsAt - now),
      sub,
      progress: total > 0 ? Math.max(0, Math.min(100, ((total - (endsAt - now)) / total) * 100)) : 0,
      pause: false,
      stop: true
    };
  }

  if (!bar) {
    elements.nowBar.hidden = true;
    return;
  }

  elements.nowBar.hidden = false;
  elements.nowLabel.textContent = bar.label;
  elements.nowTime.textContent = bar.time;
  elements.nowSub.textContent = bar.sub;
  elements.nowProgress.style.width = `${bar.progress}%`;
  elements.nowPause.hidden = !bar.pause;
  elements.nowStop.hidden = !bar.stop;

  if (bar.pause) {
    elements.nowPause.title = bar.paused ? '继续' : '暂停';
    elements.nowPause.setAttribute('aria-label', bar.paused ? '继续' : '暂停');
    elements.nowPause.innerHTML = bar.paused
      ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.4 3.4 12.2 8l-6.8 4.6z" fill="currentColor" stroke="none" /></svg>'
      : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.2 3.4v9.2M10.8 3.4v9.2" /></svg>';
  }
}

elements.nowPause.addEventListener('click', async () => {
  const pomo = currentPomodoro();
  if (!pomo) return;
  const command = pomo.status === 'paused' ? 'resume' : 'pause';
  await send({ type: 'TOOL_COMMAND', tool: 'pomodoro', command });
  await refresh();
});

elements.nowStop.addEventListener('click', async () => {
  await send({ type: 'TOOL_COMMAND', tool: 'pomodoro', command: 'stop' });
  await refresh();
});

/* ---------- 工具配置 ---------- */

async function commitToolConfig(tool, config) {
  const result = await send({ type: 'TOOL_CONFIG', tool, config });
  if (result && result.ok === false) {
    showError(result.error || '保存失败');
  }
  await refresh();
}

function setToolOpen(id) {
  openTool = openTool === id ? null : id;
  for (const row of elements.toolList.querySelectorAll('.tool-row')) {
    const on = row.dataset.tool === openTool;
    row.classList.toggle('open', on);
    row.querySelector('.adjust')?.setAttribute('aria-expanded', String(on));
    const settings = row.querySelector('.tool-settings');
    if (settings) settings.hidden = !on;
  }
}

elements.toolList?.addEventListener('click', async (event) => {
  const detail = event.target.closest('[data-tool-detail]');
  if (detail) {
    setToolOpen(detail.dataset.toolDetail);
    return;
  }

  const preset = event.target.closest('[data-range-preset]');
  if (preset) {
    const tool = preset.closest('[data-tool]')?.dataset.tool;
    const minKey = preset.dataset.minKey;
    const maxKey = preset.dataset.maxKey;
    customRanges.delete(`${tool}:${minKey}`);
    await commitToolConfig(tool, {
      [minKey]: Number(preset.dataset.min),
      [maxKey]: Number(preset.dataset.max)
    });
    return;
  }

  const custom = event.target.closest('[data-range-custom]');
  if (custom) {
    const tool = custom.closest('[data-tool]')?.dataset.tool;
    const [minKey] = custom.dataset.rangeCustom.split('|');
    customRanges.set(`${tool}:${minKey}`, true);
    const settings = custom.closest('.tool-settings');
    const range = settings?.querySelector(`[data-custom-range="${custom.dataset.rangeCustom}"]`);
    if (range) range.hidden = false;
    for (const chip of custom.parentElement.querySelectorAll('.chip')) {
      chip.classList.toggle('on', chip === custom);
    }
    return;
  }

  const toggle = event.target.closest('[data-tool-toggle]');
  if (toggle) {
    const tool = toggle.dataset.toolToggle;
    const desc = toolSnapshot?.descriptions?.find((item) => item.id === tool);
    await commitToolConfig(tool, { enabled: !desc?.enabled });
    return;
  }

  const toggleField = event.target.closest('[data-toggle-field]');
  if (toggleField) {
    const tool = toggleField.closest('[data-tool]')?.dataset.tool;
    const field = toggleField.dataset.toggleField;
    const next = toggleField.dataset.value !== '1';
    await commitToolConfig(tool, { [field]: next });
    return;
  }

  const command = event.target.closest('[data-tool-command]');
  if (command) {
    const tool = command.closest('[data-tool]')?.dataset.tool;
    await send({ type: 'TOOL_COMMAND', tool, command: command.dataset.toolCommand });
    await refresh();
  }
});

elements.toolList?.addEventListener('change', async (event) => {
  const input = event.target.closest('input[data-field]');
  if (!input) return;
  const tool = input.closest('[data-tool]')?.dataset.tool;
  const field = input.dataset.field;
  const raw = input.value;
  const value = input.type === 'time' ? raw : Number(raw);
  if (input.type !== 'time' && !Number.isFinite(value)) return;
  await commitToolConfig(tool, { [field]: value });
});

/* ---------- 后台广播 ---------- */

chrome.runtime.onMessage.addListener((message) => {
  if (
    message?.type === 'CONNECTION_CHANGED'
    || message?.type === 'STATE_UPDATED'
    || message?.type === 'CONFIG_UPDATED'
    || message?.type === 'PET_STATUS_CHANGED'
    || message?.type === 'TOOL_STATE_UPDATED'
  ) {
    refresh();
  }
});

switchTab('now');
refresh();