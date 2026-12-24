export const DEFAULT_CONFIG = {
  port: 8766,
  token: '',
  soundEnabled: true,
  volume: 0.6,
  dndStart: '23:00',
  dndEnd: '08:00',
  toolDndUntil: 0,
  petSkin: 'default',
  petSize: 100,
  petMotion: 'normal',
  bridgeEnabled: false,
  petWindowId: null
};

/* 宠物尺寸：百分比连续调节，100 = 一期大小（166px），最大 300 */
export const PET_SIZE_BASE = 166;
export const PET_SIZE_MIN = 100;
export const PET_SIZE_MAX = 300;
export const PET_SIZE_STEP = 5;
// 兼容旧配置里的三档字符串
const LEGACY_PET_SIZES = { small: 100, medium: 115, large: 130 };

export function normalizePetSize(value) {
  const legacy = LEGACY_PET_SIZES[String(value)];
  const numeric = Number(legacy ?? value);
  if (!Number.isFinite(numeric)) return DEFAULT_CONFIG.petSize;
  const clamped = Math.min(PET_SIZE_MAX, Math.max(PET_SIZE_MIN, numeric));
  return Math.round(clamped / PET_SIZE_STEP) * PET_SIZE_STEP;
}

export function petSizePx(percent) {
  return Math.round((PET_SIZE_BASE * normalizePetSize(percent)) / 100);
}

export const PET_MOTIONS = new Set(['quiet', 'normal', 'lively']);

/* 宠物皮肤：default 是水豚（只保留默认配色），knight 是墨蓝剑客（独立 SVG 骨架） */
export const PET_SKINS = new Set(['default', 'knight']);

export const SUPPORTED_ACTIVITIES = new Set([
  'session', 'plan',
  'read', 'write', 'command', 'web', 'subagent', 'mcp',
  'ask', 'permission', 'review',
  'compact', 'task', 'done', 'bye'
]);

export const ACTIVITY_LABELS = {
  session: '会话开始',
  plan: '规划思路',
  read: '读文件',
  write: '写代码',
  command: '跑命令',
  web: '查资料',
  subagent: '子代理',
  mcp: '调用工具',
  ask: '向你提问',
  permission: '等授权',
  review: '等你审阅',
  compact: '压缩整理',
  task: '子任务完成',
  done: '任务完成',
  bye: '会话结束'
};

export function activityLabel(activity) {
  return ACTIVITY_LABELS[activity] || '';
}

export const SUPPORTED_STATES = new Set(['idle', 'thinking', 'running', 'waiting', 'success', 'error']);
export const ACTIVE_STATES = new Set(['thinking', 'running', 'waiting']);
export const HISTORY_LIMIT = 50;

export function normalizeConfig(input = {}) {
  const port = Number(input.port ?? DEFAULT_CONFIG.port);
  const volume = Number(input.volume ?? DEFAULT_CONFIG.volume);
  const toolDndUntil = Number(input.toolDndUntil ?? DEFAULT_CONFIG.toolDndUntil);
  return {
    ...DEFAULT_CONFIG,
    ...input,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_CONFIG.port,
    volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : DEFAULT_CONFIG.volume,
    toolDndUntil: Number.isFinite(toolDndUntil) && toolDndUntil > Date.now() ? toolDndUntil : 0,
    petSize: normalizePetSize(input.petSize ?? DEFAULT_CONFIG.petSize),
    petSkin: PET_SKINS.has(input.petSkin) ? input.petSkin : DEFAULT_CONFIG.petSkin,
    petMotion: PET_MOTIONS.has(input.petMotion) ? input.petMotion : DEFAULT_CONFIG.petMotion,
    soundEnabled: Boolean(input.soundEnabled ?? DEFAULT_CONFIG.soundEnabled),
    bridgeEnabled: Boolean(input.bridgeEnabled ?? DEFAULT_CONFIG.bridgeEnabled)
  };
}

function timeToMinutes(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function isDndActive(config = {}, now = new Date()) {
  const start = timeToMinutes(config.dndStart);
  const end = timeToMinutes(config.dndEnd);
  if (start === null || end === null || start === end) return false;

  const current = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}

export function shouldNotify(config = {}, state, level = 'normal') {
  if (level === 'urgent') return true;
  if (state === 'waiting' || state === 'error') return true;
  if (state === 'success') return !isDndActive(config);
  return false;
}

export function shouldPlaySound(config = {}, state, level = 'normal') {
  if (!config.soundEnabled) return false;
  if (state === 'waiting' || state === 'error') return true;
  if (state === 'success') return level === 'urgent' || !isDndActive(config);
  return false;
}

export function stateLabel(state) {
  const labels = {
    idle: '待机',
    thinking: '思考中',
    running: '工作中',
    waiting: '待确认',
    success: '完成',
    error: '失败'
  };
  return labels[state] || state || '未知';
}

export function sourceLabel(source) {
  const labels = {
    workbuddy: 'Work Buddy',
    doubao: '豆包',
    'smoke-test': '冒烟测试',
    'overlay-test': '悬浮宠物测试'
  };
  return labels[source] || source || '未知来源';
}

export function formatTime(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return '-';
  const ms = value > 1e12 ? value : value * 1000;
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

export function formatDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '少于 1 秒';
  if (value < 60) return `${Math.round(value)} 秒`;
  const minutes = Math.floor(value / 60);
  const rest = Math.round(value % 60);
  if (minutes < 60) return `${minutes} 分 ${rest} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

export function normalizeTs(value) {
  const now = Math.floor(Date.now() / 1000);
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return now;
  if (numeric > 1e12) return Math.floor(numeric / 1000);
  return Math.floor(numeric);
}

export function badgeCount(tasks = {}) {
  return Object.values(tasks).filter((task) => task?.state === 'waiting').length;
}

export function activeCount(tasks = {}) {
  return Object.values(tasks).filter((task) => ACTIVE_STATES.has(task?.state)).length;
}

export function dominantState(tasks = {}) {
  const values = Object.values(tasks);
  if (values.some((task) => task?.state === 'waiting')) return 'waiting';
  if (values.some((task) => task?.state === 'running')) return 'running';
  if (values.some((task) => task?.state === 'thinking')) return 'thinking';
  if (values.some((task) => task?.state === 'error')) return 'error';
  return 'idle';
}

export function trimHistory(history = []) {
  return history.slice(0, HISTORY_LIMIT);
}
