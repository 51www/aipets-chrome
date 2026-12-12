/* 歇一会儿：番茄在跑时跟着专注块走，番茄没开时独立 20-20-20。
   同一时刻只有一个节奏在驱动宠物，归属权在番茄手里。 */

import {
  cancelAlarm,
  emit,
  getToolConfig,
  getToolState,
  on,
  patchToolState,
  refreshHud,
  scheduleAlarm,
  setAction,
  setToast,
  todayKey
} from './runtime.js';

const ID = 'microbreak';
const ALARM_AT = 'tool:microbreak:at';

export const DEFAULTS = {
  enabled: true,
  followPomodoro: true,
  intervalMin: 20,
  eyeSec: 20,
  standEnabled: true,
  standSec: 120
};

const EMPTY = {
  step: '',
  stepEndsAt: 0,
  stepDurationMs: 0,
  nextAt: 0,
  countToday: 0,
  dateKey: ''
};

let stepTimer = null;

function clearStepTimer() {
  clearTimeout(stepTimer);
  stepTimer = null;
}

async function state() {
  return getToolState(ID, EMPTY);
}

async function save(patch) {
  return patchToolState(ID, patch);
}

export function sanitize(input = {}) {
  return {
    enabled: input.enabled !== false,
    followPomodoro: input.followPomodoro !== false,
    intervalMin: Math.min(120, Math.max(5, Math.round(Number(input.intervalMin) || DEFAULTS.intervalMin))),
    eyeSec: Math.min(120, Math.max(10, Math.round(Number(input.eyeSec) || DEFAULTS.eyeSec))),
    standEnabled: input.standEnabled !== false,
    standSec: Math.min(600, Math.max(30, Math.round(Number(input.standSec) || DEFAULTS.standSec)))
  };
}

async function config() {
  return sanitize(await getToolConfig(ID, DEFAULTS));
}

async function pomodoroState() {
  return getToolState('pomodoro', { status: 'idle', endsAt: 0 });
}

/* 下一次微休息：优先排在当前专注块内，排不下就不排 */
async function scheduleNext() {
  const cfg = await config();
  cancelAlarm(ALARM_AT);
  if (!cfg.enabled) return;

  const pomo = await pomodoroState();
  if (pomo.status === 'focus' && cfg.followPomodoro) {
    const nextAt = Date.now() + cfg.intervalMin * 60000;
    if (nextAt < pomo.endsAt - 30000) {
      await save({ nextAt });
      scheduleAlarm(ALARM_AT, nextAt);
    } else {
      await save({ nextAt: 0 });
    }
    return;
  }

  if (pomo.status === 'break' || pomo.status === 'paused') {
    await save({ nextAt: 0 });
    return;
  }

  const nextAt = Date.now() + cfg.intervalMin * 60000;
  await save({ nextAt });
  scheduleAlarm(ALARM_AT, nextAt);
}

async function beginEye() {
  const cfg = await config();
  const ms = cfg.eyeSec * 1000;
  const endsAt = Date.now() + ms;
  clearStepTimer();
  await save({ step: 'eye', stepEndsAt: endsAt, stepDurationMs: ms });
  setToast(`看远处 ${cfg.eyeSec} 秒`, 6000);
  setAction('gaze', { ms: 4200 });
  await refreshHud();
  stepTimer = setTimeout(() => {
    endEye().catch(() => {});
  }, ms + 80);
}

async function endEye() {
  clearStepTimer();
  const current = await state();
  if (current.step !== 'eye') return;
  const key = todayKey();
  await save({
    step: '',
    stepEndsAt: 0,
    stepDurationMs: 0,
    countToday: (current.dateKey === key ? current.countToday : 0) + 1,
    dateKey: key
  });
  await refreshHud();
  await scheduleNext();
}

/* ---------- 番茄的节奏变化 ---------- */

export async function onPomodoroStart({ startedAt, endsAt }) {
  const cfg = await config();
  cancelAlarm(ALARM_AT);
  clearStepTimer();
  await save({ step: '', stepEndsAt: 0, stepDurationMs: 0 });
  if (!cfg.enabled || !cfg.followPomodoro) return;
  const nextAt = startedAt + cfg.intervalMin * 60000;
  if (nextAt < endsAt - 30000) {
    await save({ nextAt });
    scheduleAlarm(ALARM_AT, nextAt);
  } else {
    await save({ nextAt: 0 });
  }
}

/* 番茄进入休息后，微休息让位给番茄自己的远眺编排 */
export async function onPomodoroBreakStart() {
  cancelAlarm(ALARM_AT);
  clearStepTimer();
  await save({ step: '', stepEndsAt: 0, stepDurationMs: 0 });
}

export async function onPomodoroIdle() {
  clearStepTimer();
  await save({ step: '', stepEndsAt: 0, stepDurationMs: 0 });
  await scheduleNext();
}

export async function onAlarm(slot) {
  if (slot !== 'at') return;
  const cfg = await config();
  if (!cfg.enabled) return;

  const pomo = await pomodoroState();
  if (pomo.status === 'break' || pomo.status === 'paused') {
    await scheduleNext();
    return;
  }

  await beginEye();
}

export async function hud() {
  let current = await state();
  if (!current.step) return null;
  if (!current.stepEndsAt || current.stepEndsAt <= Date.now()) {
    // Service Worker 被回收时 setTimeout 可能没跑，这里顺手把过期状态收掉
    if (current.step === 'eye') await endEye();
    return null;
  }
  return {
    pill: {
      kind: 'eye',
      label: '远眺',
      endsAt: current.stepEndsAt,
      durationMs: current.stepDurationMs || 20000
    }
  };
}

export async function describe() {
  const cfg = await config();
  let current = await state();
  if (current.step === 'eye' && current.stepEndsAt && current.stepEndsAt <= Date.now()) {
    await endEye();
    current = await state();
  }
  const pomo = await pomodoroState();
  const base = {
    id: ID,
    name: '歇一会儿',
    icon: '👀',
    enabled: cfg.enabled,
    config: cfg,
    fields: [
      { type: 'toggle', key: 'followPomodoro', label: '跟随番茄钟' },
      { type: 'number', key: 'intervalMin', label: '间隔', min: 5, max: 120, unit: '分钟看一次远处' },
      { type: 'number', key: 'eyeSec', label: '远眺', min: 10, max: 120, unit: '秒' },
      { type: 'toggle', key: 'standEnabled', label: '番茄休息时起身' }
    ]
  };

  if (!cfg.enabled) return { ...base, text: '已停用', primary: null };

  if (current.step === 'eye') {
    return { ...base, text: '远眺中', primary: null };
  }

  if (pomo.status === 'focus' && cfg.followPomodoro) {
    const next = current.nextAt ? ` · 下次 ${new Date(current.nextAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '';
    return { ...base, text: `跟着番茄走，每 ${cfg.intervalMin} 分钟歇一眼${next}`, primary: null };
  }

  return {
    ...base,
    text: `每 ${cfg.intervalMin} 分钟看远处 ${cfg.eyeSec} 秒`,
    primary: null
  };
}

export const commands = {
  'rest-now': async () => {
    await beginEye();
    return { ok: true };
  }
};

export async function bootstrap() {
  const stored = await state();
  if (!stored.dateKey) await save(EMPTY);
  if (stored.step && stored.stepEndsAt > Date.now()) {
    const remain = stored.stepEndsAt - Date.now();
    stepTimer = setTimeout(() => endEye().catch(() => {}), remain + 80);
    return;
  }
  if (stored.step) await save({ step: '', stepEndsAt: 0, stepDurationMs: 0 });
  await scheduleNext();
}

let wired = false;

export async function init() {
  if (wired) return;
  wired = true;
  on('pomodoro:start', (payload) => onPomodoroStart(payload).catch(() => {}));
  on('pomodoro:break-start', () => onPomodoroBreakStart().catch(() => {}));
  on('pomodoro:pause', () => onPomodoroIdle().catch(() => {}));
  on('pomodoro:idle', () => onPomodoroIdle().catch(() => {}));
}

export default {
  id: ID,
  name: '歇一会儿',
  icon: '👀',
  defaults: DEFAULTS,
  sanitize,
  init,
  bootstrap,
  onAlarm,
  hud,
  describe,
  commands
};