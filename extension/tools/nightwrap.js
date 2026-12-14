/* 夜间收工：按时间和活跃度做阶梯提醒。
   只改氛围和一句话，不抢 AI 任务的状态；记录最后活跃时间供第二天早上用。 */

import {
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

const ID = 'nightwrap';
const ALARM_CHECK = 'tool:night:check';

export const DEFAULTS = {
  enabled: true,
  startTime: '22:30',
  notify: true,
  snoozeMin: 15,
  weekendRelaxMin: 30
};

const EMPTY = {
  level: 0,
  dateKey: '',
  lastCheckAt: 0,
  lastActiveAt: 0,
  lastNightActiveAt: 0,
  notifiedDate: '',
  snoozedUntil: 0,
  morningPending: false,
  morningDoneDate: ''
};

const TOASTS = {
  1: '差不多了，收个尾吧',
  2: '该睡了，明天再战',
  3: '真的很晚了，去睡吧'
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
    snoozeMin: Math.min(120, Math.max(5, Math.round(Number(input.snoozeMin) || DEFAULTS.snoozeMin))),
    weekendRelaxMin: Math.min(180, Math.max(0, Math.round(Number(input.weekendRelaxMin) || 0)))
  };
}

async function config() {
  return sanitize(await getToolConfig(ID, DEFAULTS));
}

/* 周末把起点往后推一点，避免周五晚上被按工作日催 */
async function startMinutes(cfg, date) {
  const clock = parseClock(cfg.startTime);
  const day = date.getDay();
  const relax = day === 0 || day === 6 ? cfg.weekendRelaxMin : 0;
  return Math.min(23 * 60 + 59, clock.minutes + relax);
}

function atMinutes(base, minutes) {
  const date = new Date(base);
  date.setHours(0, 0, 0, 0);
  date.setMinutes(minutes);
  return date;
}

async function planNext(now, cfg) {
  const start = await startMinutes(cfg, now);
  const startToday = atMinutes(now, start);
  const windowEnd = atMinutes(now, 2 * 60); // 次日 02:00
  if (now.getHours() < 2) {
    // 还在昨晚的时间窗里
    const next = new Date(Math.min(now.getTime() + 30 * 60000, atMinutes(now, 2 * 60).getTime()));
    scheduleAlarm(ALARM_CHECK, next.getTime());
    return;
  }
  if (now.getTime() < startToday.getTime()) {
    scheduleAlarm(ALARM_CHECK, startToday.getTime());
    return;
  }
  const nextEnd = new Date(windowEnd);
  nextEnd.setDate(nextEnd.getDate() + 1);
  const next = new Date(Math.min(now.getTime() + 30 * 60000, nextEnd.getTime()));
  scheduleAlarm(ALARM_CHECK, next.getTime());
}

async function evaluate() {
  const cfg = await config();
  const current = await state();
  const now = new Date();
  const key = todayKey(now);
  const minutes = now.getHours() * 60 + now.getMinutes();
  const start = await startMinutes(cfg, now);
  const inNight = now.getHours() < 2 || minutes >= start;

  if (!cfg.enabled) {
    await save({ level: 0 });
    await planNext(now, cfg);
    return { ok: true, level: 0 };
  }

  if (inNight) {
    const lastActive = current.lastActiveAt || Date.now();
    const active = Date.now() - lastActive < 25 * 60000;
    if (active) {
      let level = 1;
      if (now.getHours() < 2 && minutes >= 30) level = 3;
      else if (now.getHours() === 0) level = 2;
      else if (minutes >= 23 * 60 + 30) level = 2;

      const patch = {
        level,
        dateKey: key,
        lastCheckAt: Date.now(),
        lastNightActiveAt: Date.now(),
        morningPending: level >= 2
      };

      // 00:30 之后只留困倦氛围，不再弹气泡
      if (level >= 1 && level < 3) {
        setToast(TOASTS[level], 9000);
        setAction('sleepy', { ms: 3600 });
      }

      if (
        level >= 2
        && cfg.notify
        && current.notifiedDate !== key
        && Date.now() >= (current.snoozedUntil || 0)
      ) {
        toolNotify({
          id: `${ID}-${Date.now()}`,
          title: '该收工了',
          message: `现在 ${clockLabel(Date.now())}，先去睡，剩下的明天再说。`,
          buttons: [{ title: `再干 ${cfg.snoozeMin} 分钟`, command: 'snooze' }, { title: '去睡了' }],
          tool: ID,
          action: 'snooze'
        });
        patch.notifiedDate = key;
      }

      await save(patch);
      await refreshHud();
    } else {
      await save({ level: 0, lastCheckAt: Date.now() });
    }

    await planNext(now, cfg);
    return { ok: true, level: (await state()).level };
  }

  // 白天：补一句昨晚几点收的
  if (
    current.morningPending
    && now.getHours() >= 6
    && now.getHours() < 12
    && current.morningDoneDate !== key
  ) {
    const when = current.lastNightActiveAt ? clockLabel(current.lastNightActiveAt) : '很晚';
    setToast(`昨晚 ${when} 才收，今天悠着点`, 9000);
    await save({ morningPending: false, morningDoneDate: key, level: 0 });
  } else if (current.level !== 0) {
    await save({ level: 0 });
  }

  await planNext(now, cfg);
  return { ok: true, level: 0 };
}

export async function touchActivity(ts = Date.now()) {
  const current = await state();
  if (ts - (current.lastActiveAt || 0) < 15000) return;
  await save({ lastActiveAt: ts });

  // 夜里回到电脑前，别等下一次 30 分钟的轮询才开口
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const start = await startMinutes(await config(), now);
  if (now.getHours() < 2 || minutes >= start) {
    scheduleAlarm(ALARM_CHECK, Date.now() + 60 * 1000);
  }
}

export async function snooze() {
  const cfg = await config();
  const until = Date.now() + cfg.snoozeMin * 60000;
  await save({ snoozedUntil: until, notifiedDate: todayKey() });
  setToast(`好，${cfg.snoozeMin} 分钟后再说`, 4000);
  return { ok: true, until };
}

export async function onAlarm(slot) {
  if (slot === 'check') await evaluate();
}

export async function hud() {
  const current = await state();
  if (!current.level) return null;
  if (Date.now() - (current.lastNightActiveAt || 0) > 10 * 60000) return null;
  return {
    mood: {
      name: 'sleepy',
      endsAt: (current.lastNightActiveAt || Date.now()) + 10 * 60000
    }
  };
}

export async function describe() {
  const cfg = await config();
  const current = await state();
  const base = {
    id: ID,
    name: '收工',
    icon: '🌙',
    enabled: cfg.enabled,
    config: cfg,
    fields: [
      { type: 'time', key: 'startTime', label: '开始时间' },
      { type: 'toggle', key: 'notify', label: '弹系统通知' },
      { type: 'number', key: 'weekendRelaxMin', label: '周末顺延', min: 0, max: 180, unit: '分钟' },
      { type: 'number', key: 'snoozeMin', label: '稍后提醒', min: 5, max: 120, unit: '分钟' }
    ]
  };
  if (!cfg.enabled) return { ...base, text: '已停用', primary: null };
  if (current.level >= 2) {
    return { ...base, text: `${cfg.startTime} 起提醒过你，早点睡`, primary: null };
  }
  return { ...base, text: `${cfg.startTime} 后如果还醒着，会提醒收工`, primary: null };
}

export const commands = {
  snooze,
  check: evaluate
};

export async function bootstrap() {
  const current = await state();
  if (!current.lastActiveAt) await save({ lastActiveAt: Date.now() });
  await planNext(new Date(), await config());
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const start = await startMinutes(await config(), now);
  if (now.getHours() < 2 || minutes >= start) {
    await evaluate();
  }
}

export default {
  id: ID,
  name: '收工',
  icon: '🌙',
  defaults: DEFAULTS,
  sanitize,
  bootstrap,
  onAlarm,
  hud,
  describe,
  commands
};