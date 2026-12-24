import { activityLabel, formatDuration, formatTime, sourceLabel, stateLabel } from '../shared.js';

const list = document.querySelector('#historyList');
const clearButton = document.querySelector('#clearHistory');
const focusTaskId = location.hash ? decodeURIComponent(location.hash.slice(1)) : '';

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, resolve);
  });
}

function createButton(label, className, action, taskId) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.dataset.action = action;
  button.dataset.taskId = taskId;
  return button;
}

function renderHistory(history) {
  list.textContent = '';

  if (!history.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '暂无历史记录。';
    list.appendChild(empty);
    return;
  }

  let focusTarget = null;

  for (const item of history) {
    const card = document.createElement('article');
    card.className = 'history-item';
    if (item.taskId === focusTaskId) {
      card.classList.add('focused');
      focusTarget = card;
    }

    const titleRow = document.createElement('div');
    titleRow.className = 'history-title';

    const title = document.createElement('span');
    title.textContent = item.title || '未命名任务';

    const badge = document.createElement('span');
    badge.className = `badge ${item.state || ''}`;
    badge.textContent = stateLabel(item.state);

    titleRow.append(title, badge);

    const meta = document.createElement('div');
    meta.className = 'history-meta';
    const duration = item.durationText || (item.duration === null ? '进行中' : formatDuration(item.duration));
    const activity = activityLabel(item.activity);
    meta.textContent = `${sourceLabel(item.source)} · ${formatTime(item.ts || item.endedAt)} · 耗时 ${duration}${activity ? ` · ${activity}` : ''}`;

    card.append(titleRow, meta);

    if (item.message) {
      const message = document.createElement('div');
      message.className = 'history-message';
      message.textContent = item.message;
      card.appendChild(message);
    }

    const actions = document.createElement('div');
    actions.className = 'history-actions';
    actions.append(
      createButton(item.state === 'error' ? '复制错误信息' : '复制详情', 'ghost', 'copy', item.taskId),
      createButton('删除', 'danger', 'delete', item.taskId)
    );
    card.appendChild(actions);

    list.appendChild(card);
  }

  if (focusTarget) {
    focusTarget.scrollIntoView({ block: 'center' });
  }
}

async function load() {
  const response = await send({ type: 'GET_STATE' });
  if (response?.ok) renderHistory(response.history || []);
}

list.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;

  const { action, taskId } = button.dataset;
  if (action === 'copy') {
    const response = await send({ type: 'GET_STATE' });
    const item = (response?.history || []).find((entry) => entry.taskId === taskId);
    const text = item ? `${item.title}\n${item.message || ''}` : '';
    if (text) {
      await navigator.clipboard.writeText(text);
      button.textContent = '已复制';
      setTimeout(() => {
        button.textContent = item.state === 'error' ? '复制错误信息' : '复制详情';
      }, 900);
    }
  }

  if (action === 'delete') {
    if (!window.confirm('删除这条历史记录？')) return;
    await send({ type: 'DELETE_HISTORY_ITEM', taskId });
    await load();
  }
});

clearButton.addEventListener('click', async () => {
  if (!window.confirm('确定清空全部历史记录？')) return;
  await send({ type: 'CLEAR_HISTORY' });
  await load();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'STATE_UPDATED' && Array.isArray(message.history)) {
    renderHistory(message.history);
  }
});

load();
