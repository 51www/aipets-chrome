/* 喝水：只在白天窗口提醒，默认 50 分钟一次。
   用 toast 而不是药丸，避免和番茄/远眺的倒计时抢位置。 */

import {
  cancelAlarm,
  clockLabel,
  getToolConfig,
  getToolState,
  parseClock,
  patchToolState,
  refreshHud,
  scheduleAlarm,
  setAction,
  setToast,
  todayKey,
  toolNotify
} from './runtime.js';

const ID = 'water';
const ALARM_AT = 'tool:water:at';

export const DEFAULTS = {
  enabled: true,
  startTime: '09:00',
  endTime: '20:00',
  intervalMin: 50,
  goal: 6,
  notify: true
};

const EMPTY = {
  nextAt: 0,
  lastPromptAt: 0,
  countToday: 0,
  dateKey: ''
};

async function state() {
  return getToolState(ID, EMPTY);
}

async function save(patch) {
  return patchToolState(ID, patch);
}

export function sanitize(input = {}) {
  const startTime = /^\d{1,2}:\d{2}$/.test(String(input.startTime || '')) ? input.startTime : DEFAULTS.startTime;
  const endTime = /^\d{1,2}:\d{2}$/.test(String(input.endTime || '')) ? input.endTime : DEFAULTS.endTime;
  return {
    enabled: input.enabled !== false,
    startTime,
    endTime,
    intervalMin: Math.min(180, Math.max(15, Math.round(Number(input.intervalMin) || DEFAULTS.intervalMin))),
    goal: Math.min(16, Math.max(1, Math.round(Number(input.goal) || DEFAULTS.goal))),
    notify: input.notify !== false
  };
}

async function config() {
  return sanitize(await getToolConfig(ID, DEFAULTS));
}

function atClock(base, text, addDays = 0) {
  const clock = parseClock(text);
  const date = new Date(base);
  date.setHours(clock.hour, clock.minute, 0, 0);
  date.setDate(date.getDate() + addDays);
  return date;
}

function inWindow(now, cfg) {
  const start = atClock(now, cfg.startTime);
  const end = atClock(now, cfg.endTime);
  return now >= start && now < end;
}

async function scheduleNext({ from = Date.now() } = {}) {
  const cfg = await config();
  cancelAlarm(ALARM_AT);
  if (!cfg.enabled) {
    await save({ nextAt: 0 });
    return;
  }

  const now = new Date();
  const startToday = atClock(now, cfg.startTime);
  const endToday = atClock(now, cfg.endTime);
  let target;

  if (now < startToday) {
    target = startToday;
  } else if (now >= endToday) {
    target = atClock(now, cfg.startTime, 1);
  } else {
    target = new Date(Math.max(from, now.getTime()) + cfg.intervalMin * 60000);
    if (target >= endToday) target = atClock(now, cfg.startTime, 1);
  }

  await save({ nextAt: target.getTime() });
  scheduleAlarm(ALARM_AT, target.getTime());
}

async function ensureToday() {
  const current = await state();
  const key = todayKey();
  if (current.dateKey === key) return current;
  await save({ dateKey: key, countToday: 0, lastPromptAt: 0 });
  return { ...current, dateKey: key, countToday: 0, lastPromptAt: 0 };
}

export async function prompt() {
  const cfg = await config();
  if (!cfg.enabled) return { ok: true, skipped: true };
  const current = await ensureToday();
  if (!inWindow(new Date(), cfg)) {
    await scheduleNext();
    return { ok: true, skipped: true };
  }

  const text = current.countToday >= cfg.goal
    ? `今天已经 ${current.countToday} 杯，再喝一口也不错`
    : `喝口水 · 今天 ${current.countToday}/${cfg.goal} 杯`;
  setToast(text, 9000);
  setAction('drink', { ms: 3200 });
  if (cfg.notify) {
    toolNotify({
      id: `${ID}-${Date.now()}`,
      title: '喝口水',
      message: text,
      buttons: [{ title: '喝了一杯', command: 'drink' }, { title: '10 分钟后', command: 'snooze' }],
      tool: ID,
      action: 'drink'
    });
  }
  await save({ lastPromptAt: Date.now() });
  await scheduleNext();
  return { ok: true };
}

export async function drink() {
  const cfg = await config();
  const current = await ensureToday();
  const countToday = current.countToday + 1;
  await save({ countToday, dateKey: todayKey(), lastPromptAt: Date.now() });
  setToast(`第 ${countToday} 杯，记下了`, 3500);
  setAction('drink', { ms: 2600 });
  await refreshHud();
  await scheduleNext();
  return { ok: true, countToday, goal: cfg.goal };
}

export async function snooze(minutes = 10) {
  const delay = Math.min(60, Math.max(1, Math.round(Number(minutes) || 10)));
  cancelAlarm(ALARM_AT);
  const nextAt = Date.now() + delay * 60000;
  await save({ nextAt });
  scheduleAlarm(ALARM_AT, nextAt);
  setToast(`${delay} 分钟后再提醒你`, 3000);
  return { ok: true, nextAt };
}

export async function onAlarm(slot) {
  if (slot === 'at') await prompt();
}

export async function hud() {
  return null;
}

export async function describe() {
  const cfg = await config();
  const current = await ensureToday();
  const base = {
    id: ID,
    name: '喝水',
    icon: '💧',
    enabled: cfg.enabled,
    config: cfg,
    fields: [
      { type: 'time', key: 'startTime', label: '开始' },
      { type: 'time', key: 'endTime', label: '结束' },
      { type: 'number', key: 'intervalMin', label: '间隔', min: 15, max: 180, unit: '分钟' },
      { type: 'number', key: 'goal', label: '目标', min: 1, max: 16, unit: '杯 / 天' },
      { type: 'toggle', key: 'notify', label: '弹系统通知' }
    ]
  };

  if (!cfg.enabled) return { ...base, text: '已停用', primary: null };
  const next = current.nextAt ? ` · 下次 ${clockLabel(current.nextAt)}` : '';
  return {
    ...base,
    text: `今天 ${current.countToday}/${cfg.goal} 杯${next}`,
    primary: 'drink',
    primaryText: current.countToday >= cfg.goal ? '再喝一杯' : '喝了一杯'
  };
}

export const commands = {
  drink,
  snooze,
  prompt
};

export async function bootstrap() {
  await ensureToday();
  await scheduleNext();
}

export default {
  id: ID,
  name: '喝水',
  icon: '💧',
  defaults: DEFAULTS,
  sanitize,
  bootstrap,
  onAlarm,
  hud,
  describe,
  commands
};