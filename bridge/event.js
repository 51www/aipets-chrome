import crypto from 'node:crypto';

export const SUPPORTED_STATES = new Set(['idle', 'thinking', 'running', 'waiting', 'success', 'error']);

// 宠物头顶标签用：默认按 source 给一个 3~5 字以内的短名，调用方也可以用 label 覆盖
const SOURCE_LABELS = {
  doubao: '豆包',
  workbuddy: '伙伴',
  codebuddy: 'CodeBuddy',
  trae: 'Trae',
  mcode: 'MCode',
  cursor: 'Cursor',
  claude: 'Claude',
  other: '其他'
};

// 宠物身边的小道具：按来源猜"在干什么"，标题里出现更明确的关键词时以标题为准
const PROP_BY_SOURCE = {
  codebuddy: 'code',
  trae: 'code',
  mcode: 'code',
  cursor: 'code',
  claude: 'code',
  doubao: 'chat',
  workbuddy: 'chat'
};

const PROP_RULES = [
  { prop: 'search', re: /搜|检索|查找|调研|资料|research|search/i },
  { prop: 'write', re: /写|文档|报告|总结|稿|方案|write|draft|doc/i },
  { prop: 'code', re: /代码|开发|重构|修复|调试|接口|bug|code|refactor|debug|fix/i }
];

export const SUPPORTED_PROPS = new Set(['code', 'write', 'search', 'chat']);

// 子状态 activity：在主状态不变的前提下，说明「具体在干什么」
// 由 hook 脚本按事件/工具名推断，未知值一律忽略，旧调用方不传也不受影响
export const SUPPORTED_ACTIVITIES = new Set([
  'session', 'plan',
  'read', 'write', 'command', 'web', 'subagent', 'mcp',
  'ask', 'permission', 'review',
  'compact', 'task', 'done', 'bye'
]);

function inferProp(source, title) {
  const text = String(title || '');
  for (const rule of PROP_RULES) {
    if (rule.re.test(text)) return rule.prop;
  }
  return PROP_BY_SOURCE[source] || 'chat';
}

function cleanString(value, fallback, maxLength = 300) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLength);
}

function cleanSource(value) {
  const source = cleanString(value, 'unknown', 64).toLowerCase();
  return source.replace(/[^a-z0-9_-]/g, '') || 'unknown';
}

function normalizeTs(value) {
  const now = Math.floor(Date.now() / 1000);
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return now;
  if (numeric > 1e12) return Math.floor(numeric / 1000);
  return Math.floor(numeric);
}

export function normalizeEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('请求体必须是 JSON 对象');
  }

  const state = cleanString(input.state, '', 20);
  if (!SUPPORTED_STATES.has(state)) {
    throw new Error(`state 只支持 idle、thinking、running、waiting、success、error，收到：${state || '空'}`);
  }

  const token = cleanString(input.token, '', 300);
  if (!token) {
    throw new Error('缺少 token');
  }

  const source = cleanSource(input.source);
  const taskId = cleanString(
    input.taskId,
    `${source}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
    120
  );
  const title = cleanString(input.title, '未命名任务', 160);
  const message = cleanString(input.message, defaultMessage(state), 500);
  const level = input.level === 'urgent' ? 'urgent' : 'normal';
  const progress = Number(input.progress);
  const label = cleanString(input.label, '', 12) || SOURCE_LABELS[source] || '';
  const prop = SUPPORTED_PROPS.has(input.prop) ? input.prop : inferProp(source, title);
  const activity = typeof input.activity === 'string' && SUPPORTED_ACTIVITIES.has(input.activity)
    ? input.activity
    : '';

  return {
    token,
    taskId,
    source,
    state,
    label,
    prop,
    activity,
    title,
    message,
    progress: Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : null,
    level,
    ts: normalizeTs(input.ts)
  };
}

function defaultMessage(state) {
  if (state === 'idle') return '任务已空闲';
  if (state === 'thinking') return '任务正在思考';
  if (state === 'running') return '任务正在执行';
  if (state === 'waiting') return '任务需要你确认';
  if (state === 'success') return '任务已完成';
  return '任务失败';
}
