/* 工具运行时：配置、运行态、闹钟、事件与 HUD 广播。
   工具模块只依赖这里，不直接碰 background，避免循环引用。 */

const CONFIG_KEY = 'toolsConfig';
const STATE_KEY = 'toolState';

let adapters = {
  sendHud: () => {},
  notify: () => {},
  sound: () => {},
  refreshIndicators: () => {}
};

let hudBuilder = null;
let lastHud = null;
let toast = null;
let action = null;
const listeners = new Map();

export function setToolAdapters(next = {}) {
  adapters = { ...adapters, ...next };
}

export function setHudBuilder(builder) {
  hudBuilder = builder;
}

export function getLastHud() {
  return lastHud;
}

/* ---------- 事件总线：SW 内的一次唤醒有效，跨唤醒靠存储里的时间戳 ---------- */

export function on(event, handler) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(handler);
  return () => listeners.get(event)?.delete(handler);
}

export function emit(event, payload) {
  const set = listeners.get(event);
  if (!set) return;
  for (const handler of set) {
    try {
      handler(payload);
    } catch (error) {
      console.warn(`[tools] ${event} 处理失败`, error);
    }
  }
}

/* ---------- 配置 ---------- */

export async function getToolConfigs() {
  const stored = await chrome.storage.local.get({ [CONFIG_KEY]: {} });
  return stored[CONFIG_KEY] || {};
}

export async function getToolConfig(id, defaults = {}) {
  const all = await getToolConfigs();
  return { ...defaults, ...(all[id] || {}) };
}

export async function setToolConfig(id, partial = {}) {
  const all = await getToolConfigs();
  const next = { ...(all[id] || {}), ...partial };
  await chrome.storage.local.set({ [CONFIG_KEY]: { ...all, [id]: next } });
  return next;
}

export async function replaceToolConfigs(next = {}) {
  await chrome.storage.local.set({ [CONFIG_KEY]: next });
  return next;
}

/* ---------- 运行态 ---------- */

export async function getRuntimeAll() {
  const stored = await chrome.storage.local.get({ [STATE_KEY]: {} });
  return stored[STATE_KEY] || {};
}

export async function getToolState(id, defaults = {}) {
  const all = await getRuntimeAll();
  return { ...defaults, ...(all[id] || {}) };
}

export async function patchToolState(id, patch = {}) {
  const all = await getRuntimeAll();
  const next = { ...(all[id] || {}), ...patch };
  await chrome.storage.local.set({ [STATE_KEY]: { ...all, [id]: next } });
  return next;
}

export async function replaceToolState(next = {}) {
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

/* ---------- 闹钟 ---------- */

export function scheduleAlarm(name, when) {
  const target = Math.max(Date.now() + 1000, Number(when) || 0);
  chrome.alarms.create(name, { when: target });
}

export function scheduleEvery(name, minutes) {
  chrome.alarms.create(name, { periodInMinutes: Math.max(1, Number(minutes) || 1) });
}

export function cancelAlarm(name) {
  chrome.alarms.clear(name);
}

/* ---------- HUD ---------- */

export function setToast(text, ms = 7000) {
  const value = String(text || '').trim();
  if (!value) return;
  toast = { text: value, at: Date.now(), ms };
  refreshHud();
}

export function clearToast() {
  toast = null;
}

/* 一次性生活动作：和 pill / mood / toast 并列，宠物页自己决定怎么演。
   action 只负责"现在做一个动作"，不占常驻 HUD，也不参与工具状态机。 */
export function setAction(name, options = {}) {
  const value = String(name || '').trim();
  if (!value) {
    action = null;
    refreshHud();
    return;
  }
  const ms = Math.min(15000, Math.max(800, Math.round(Number(options.ms) || 3200)));
  action = {
    name: value,
    at: Date.now(),
    ms,
    prop: String(options.prop || value),
    text: String(options.text || '').trim()
  };
  refreshHud();
}

export function clearAction() {
  action = null;
  refreshHud();
}

export async function refreshHud() {
  if (!hudBuilder) return;
  let parts = {};
  try {
    parts = (await hudBuilder()) || {};
  } catch (error) {
    console.warn('[tools] 生成 HUD 失败', error);
  }

  const fresh = toast && Date.now() - toast.at < (toast.ms || 7000) ? toast : null;
  const freshAction = action && Date.now() - action.at < action.ms ? action : null;
  const hud = {
    pill: parts.pill || null,
    mood: parts.mood || null,
    toast: fresh ? { text: fresh.text, at: fresh.at, endsAt: fresh.at + (fresh.ms || 7000) } : null,
    action: freshAction,
    at: Date.now()
  };

  // 只有内容真的变了才推送，避免每分钟刷一次覆盖宠物页的本地倒计时
  const prev = lastHud;
  const same =
    prev
    && JSON.stringify(prev.pill) === JSON.stringify(hud.pill)
    && JSON.stringify(prev.mood) === JSON.stringify(hud.mood)
    && (prev.toast?.text || '') === (hud.toast?.text || '')
    && (prev.toast?.at || 0) === (hud.toast?.at || 0)
    && (prev.action?.name || '') === (hud.action?.name || '')
    && (prev.action?.at || 0) === (hud.action?.at || 0);
  lastHud = hud;
  if (!same) adapters.sendHud(hud);
}

/* ---------- 适配器快捷方法 ---------- */

export function toolSound(state) {
  try {
    adapters.sound(state);
  } catch {
  }
}

export function toolNotify(payload) {
  try {
    adapters.notify(payload);
  } catch (error) {
    console.warn('[tools] 通知失败', error);
  }
}

export function refreshBadge() {
  try {
    adapters.refreshIndicators();
  } catch {
  }
}

/* ---------- 小工具 ---------- */

export function todayKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function parseClock(text, fallback = '22:30') {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || ''));
  if (!match) return parseClock(fallback, '00:00');
  const hour = Math.min(23, Math.max(0, Number(match[1])));
  const minute = Math.min(59, Math.max(0, Number(match[2])));
  return { hour, minute, minutes: hour * 60 + minute };
}

export function clockLabel(ts) {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function pickMinutes(min, max, lastPick) {
  const lo = Math.max(1, Math.round(Number(min) || 1));
  const hi = Math.max(lo, Math.round(Number(max) || lo));
  let value = lo + Math.floor(Math.random() * (hi - lo + 1));
  // 区间够宽时，避开上一次的取值，避免连着两次都撞到同一个数
  if (hi - lo >= 3 && value === lastPick) {
    value = lo + ((value - lo + 1) % (hi - lo + 1));
  }
  return value;
}

export function clockText(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}