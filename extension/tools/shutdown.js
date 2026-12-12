/* 下班：和 22:30 的「收工」分开，负责结束工作而不是结束一天。
   提醒后给一个 2 分钟收尾仪式：保存、写明天第一件事、关编辑器、收桌面。 */

import {
  clockLabel,
  clockText,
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

const ID = 'shutdown';
const ALARM_CHECK = 'tool:shutdown:check';

export const DEFAULTS = {
  enabled: true,
  startTime: '18:30',
  notify: true,
  ritualMin: 2,
  weekendRelaxMin: 30
};

const EMPTY = {
  level: 0,
  dateKey: '',
  notifiedDate: '',
  snoozedUntil: 0,
  ritualEndsAt: 0,
  doneDate: ''
};

async function state() {
  return getToolState(ID, EMPTY);
}

async function save(patch) {
  return patchToolState(ID, patch);
}

export function sanitize(input = {}) {
  return {
    enabled: input.enabled !== false,
    startTime: /^\d{1,2}:\d{2}$/.test(String(input.startTime || '')) ? input.startTime : DEFAULTS.startTime,
    notify: input.notify !== false,
    ritualMin: Math.min(10, Math.max(1, Math.round(Number(input.ritualMin) || DEFAULTS.ritualMin))),
    weekendRelaxMin: Math.min(180, Math.max(0, Math.round(Number(input.weekendRelaxMin) || 0)))
  };
}

async function config() {
  return sanitize(await getToolConfig(ID, DEFAULTS));
}

function atMinutes(base, minutes, addDays = 0) {
  const date = new Date(base);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + addDays);
  date.setMinutes(minutes);
  return date;
}

async function startMinutes(cfg, date) {
  const clock = parseClock(cfg.startTime);
  const day = date.getDay();
  const relax = day === 0 || day === 6 ? cfg.weekendRelaxMin : 0;
  return Math.min(23 * 60 + 59, clock.minutes + relax);
}

async function planNext(now, cfg) {
  const start = await startMinutes(cfg, now);
  const startToday = atMinutes(now, start);
  if (now < startToday) {
    scheduleAlarm(ALARM_CHECK, startToday.getTime());
    return;
  }
  const next = new Date(Math.min(now.getTime() + 30 * 60000, atMinutes(now, 23 * 60 + 59).getTime()));
  if (next <= now) {
    scheduleAlarm(ALARM_CHECK, atMinutes(now, start, 1).getTime());
  } else {
    scheduleAlarm(ALARM_CHECK, next.getTime());
  }
}

async function evaluate() {
  const cfg = await config();
  const current = await state();
  const now = new Date();
  const key = todayKey(now);

  if (!cfg.enabled) {
    await save({ level: 0, ritualEndsAt: 0 });
    await planNext(now, cfg);
    return { ok: true, level: 0 };
  }

  const start = await startMinutes(cfg, now);
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (minutes < start || current.doneDate === key) {
    await save({ level: 0 });
    await planNext(now, cfg);
    return { ok: true, level: 0 };
  }

  if (current.ritualEndsAt && current.ritualEndsAt > Date.now()) {
    scheduleAlarm(ALARM_CHECK, current.ritualEndsAt);
    return { ok: true, level: current.level || 1 };
  }

  if (current.ritualEndsAt && current.ritualEndsAt <= Date.now()) {
    await save({ ritualEndsAt: 0 });
    setToast('收尾时间到了，点「完成了」再走', 8000);
  }

  if (
    cfg.notify
    && current.notifiedDate !== key
    && Date.now() >= (current.snoozedUntil || 0)
  ) {
    toolNotify({
      id: `${ID}-${Date.now()}`,
      title: '该下班了',
      message: '保存、写明天第一件事、关编辑器，然后离开电脑。',
      buttons: [{ title: '开始收尾', command: 'start' }, { title: '15 分钟后', command: 'snooze' }],
      tool: ID,
      action: 'start'
    });
    setToast('该下班了，收个尾吧', 9000);
    setAction('leave', { ms: 3500 });
    await save({ level: 1, dateKey: key, notifiedDate: key });
  }

  await planNext(now, cfg);
  return { ok: true, level: 1 };
}

export async function startRitual() {
  const cfg = await config();
  if (!cfg.enabled) return { ok: false, error: '下班提醒已停用' };
  const ritualEndsAt = Date.now() + cfg.ritualMin * 60000;
  await save({ level: 1, ritualEndsAt, dateKey: todayKey() });
  setToast('保存 → 写明天第一件事 → 关编辑器 → 收桌面', 12000);
  setAction('leave', { ms: 4000 });
  await refreshHud();
  scheduleAlarm(ALARM_CHECK, ritualEndsAt);
  return { ok: true, ritualEndsAt };
}

export async function complete() {
  const key = todayKey();
  await save({ doneDate: key, ritualEndsAt: 0, level: 0, notifiedDate: key });
  setToast('下班了，明天见', 5000);
  setAction('leave', { ms: 3000 });
  await refreshHud();
  return { ok: true };
}

export async function snooze(minutes = 15) {
  const delay = Math.min(120, Math.max(5, Math.round(Number(minutes) || 15)));
  const until = Date.now() + delay * 60000;
  await save({ snoozedUntil: until, notifiedDate: todayKey() });
  setToast(`好，${delay} 分钟后再说`, 3500);
  scheduleAlarm(ALARM_CHECK, until);
  return { ok: true, until };
}

export async function onAlarm(slot) {
  if (slot === 'check') await evaluate();
}

export async function hud() {
  return null;
}

export async function describe() {
  const cfg = await config();
  const current = await state();
  const key = todayKey();
  const base = {
    id: ID,
    name: '下班',
    icon: '🚪',
    enabled: cfg.enabled,
    config: cfg,
    fields: [
      { type: 'time', key: 'startTime', label: '提醒时间' },
      { type: 'number', key: 'ritualMin', label: '收尾时长', min: 1, max: 10, unit: '分钟' },
      { type: 'toggle', key: 'notify', label: '弹系统通知' },
      { type: 'number', key: 'weekendRelaxMin', label: '周末顺延', min: 0, max: 180, unit: '分钟' }
    ]
  };

  if (!cfg.enabled) return { ...base, text: '已停用', primary: null };
  if (current.doneDate === key) return { ...base, text: '今天已经收尾，明天见', primary: null };
  if (current.ritualEndsAt && current.ritualEndsAt > Date.now()) {
    return {
      ...base,
      text: `收尾中 · 还剩 ${clockText(current.ritualEndsAt - Date.now())}`,
      primary: 'complete',
      primaryText: '完成了'
    };
  }
  const next = current.snoozedUntil > Date.now()
    ? ` · ${clockLabel(current.snoozedUntil)} 再提醒`
    : ` · ${cfg.startTime} 提醒`;
  return {
    ...base,
    text: `保存、写明天第一件事、关编辑器${next}`,
    primary: 'start',
    primaryText: '开始收尾'
  };
}

export const commands = {
  start: startRitual,
  complete,
  snooze,
  check: evaluate
};

export async function bootstrap() {
  const current = await state();
  if (current.ritualEndsAt > Date.now()) {
    scheduleAlarm(ALARM_CHECK, current.ritualEndsAt);
    return;
  }
  await planNext(new Date(), await config());
}

export default {
  id: ID,
  name: '下班',
  icon: '🚪',
  defaults: DEFAULTS,
  sanitize,
  bootstrap,
  onAlarm,
  hud,
  describe,
  commands
};