/* 番茄钟：随机专注区间 + 结束自动进入休息编排。
   计时以绝对时间戳为准，service worker 睡着了也不会漂。 */

import {
  cancelAlarm,
  clockText,
  emit,
  getRuntimeAll,
  getToolConfig,
  getToolState,
  patchToolState,
  pickMinutes,
  refreshBadge,
  refreshHud,
  scheduleAlarm,
  scheduleEvery,
  setAction,
  setToast,
  todayKey,
  toolNotify,
  toolSound
} from './runtime.js';

const ID = 'pomodoro';
const ALARM_END = 'tool:pomodoro:end';
const ALARM_STEP = 'tool:pomodoro:step';
const ALARM_TICK = 'tool:pomodoro:tick';

export const DEFAULTS = {
  enabled: true,
  focusMin: 20,
  focusMax: 40,
  breakMin: 5,
  breakMax: 10,
  longBreakEvery: 4,
  longBreakMin: 15,
  longBreakMax: 25,
  autoStartNext: false,
  sound: true
};

const EMPTY = {
  status: 'idle',
  startedAt: 0,
  endsAt: 0,
  durationMin: 0,
  remainingMs: 0,
  step: '',
  stepEndsAt: 0,
  stepDurationMs: 0,
  longBreak: false,
  lastPick: 0,
  breakPick: 0,
  longBreakPick: 0,
  roundsToday: 0,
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
  const min = Math.min(180, Math.max(1, Math.round(Number(input.focusMin) || DEFAULTS.focusMin)));
  const max = Math.min(240, Math.max(min, Math.round(Number(input.focusMax) || DEFAULTS.focusMax)));
  const breakMin = Math.min(60, Math.max(1, Math.round(Number(input.breakMin) || DEFAULTS.breakMin)));
  const breakMax = Math.min(90, Math.max(breakMin, Math.round(Number(input.breakMax) || DEFAULTS.breakMax)));
  const longBreakMin = Math.min(90, Math.max(5, Math.round(Number(input.longBreakMin) || DEFAULTS.longBreakMin)));
  const longBreakMax = Math.min(120, Math.max(longBreakMin, Math.round(Number(input.longBreakMax) || DEFAULTS.longBreakMax)));
  return {
    enabled: input.enabled !== false,
    focusMin: min,
    focusMax: max,
    breakMin,
    breakMax,
    longBreakEvery: Math.min(8, Math.max(2, Math.round(Number(input.longBreakEvery) || DEFAULTS.longBreakEvery))),
    longBreakMin,
    longBreakMax,
    autoStartNext: Boolean(input.autoStartNext),
    sound: input.sound !== false
  };
}

async function config() {
  return sanitize(await getToolConfig(ID, DEFAULTS));
}

/* ---------- 休息编排：远眺 20 秒 → 起身 2 分钟 → 自由休息 ---------- */

async function beginStep(kind, ms, snapshot) {
  clearStepTimer();
  const endsAt = Date.now() + ms;
  await save({ step: kind, stepEndsAt: endsAt, stepDurationMs: ms, endsAt: snapshot.endsAt });
  if (kind === 'eye') {
    setToast('看远处 20 秒', 6000);
    setAction('gaze', { ms: 4200 });
  } else if (kind === 'stand') {
    setToast('起来走两步', 8000);
    setAction('stand', { ms: 3000 });
    toolSound('waiting');
  }
  await refreshHud();

  if (ms <= 25000) {
    // 闹钟最小间隔 30 秒，20 秒的远眺用内存定时器；SW 若被回收，靠 tick / 下次唤醒补算
    stepTimer = setTimeout(() => {
      advanceStep().catch(() => {});
    }, ms + 80);
  } else {
    scheduleAlarm(ALARM_STEP, endsAt);
  }
}

async function advanceStep() {
  const now = Date.now();
  const current = await state();
  if (current.status !== 'break') return;
  if (current.step === 'eye') {
    const micro = await getToolConfig('microbreak', { standEnabled: true, standSec: 120 });
    if (micro.standEnabled === false) {
      await save({ step: 'free', stepEndsAt: current.endsAt, stepDurationMs: 0 });
    } else {
      const seconds = Math.min(600, Math.max(20, Number(micro.standSec) || 120));
      await beginStep('stand', seconds * 1000, current);
    }
    return;
  }
  if (current.step === 'stand' && current.stepEndsAt <= now) {
    await save({ step: 'free', stepEndsAt: current.endsAt, stepDurationMs: 0 });
    await refreshHud();
  }
}

/* ---------- 开始 / 暂停 / 停止 ---------- */

export async function start() {
  const cfg = await config();
  if (!cfg.enabled) return { ok: false, error: '番茄钟已停用' };

  clearStepTimer();
  cancelAlarm(ALARM_STEP);
  const prev = await state();
  const minutes = pickMinutes(cfg.focusMin, cfg.focusMax, prev.lastPick);
  const startedAt = Date.now();
  const endsAt = startedAt + minutes * 60000;
  const key = todayKey();

  await save({
    status: 'focus',
    startedAt,
    endsAt,
    durationMin: minutes,
    remainingMs: 0,
    step: '',
    stepEndsAt: 0,
    lastPick: minutes,
    roundsToday: prev.dateKey === key ? prev.roundsToday : 0,
    dateKey: key
  });

  scheduleAlarm(ALARM_END, endsAt);
  scheduleEvery(ALARM_TICK, 1);
  emit('pomodoro:start', { startedAt, endsAt, minutes });
  setToast(`专注 ${minutes} 分钟，走起`, 5000);
  await refreshHud();
  refreshBadge();
  return { ok: true, minutes, endsAt };
}

export async function pause() {
  const current = await state();
  if (current.status !== 'focus') return { ok: false, error: '当前没有在专注' };
  const remaining = Math.max(0, current.endsAt - Date.now());
  clearStepTimer();
  cancelAlarm(ALARM_END);
  cancelAlarm(ALARM_TICK);
  await save({ status: 'paused', remainingMs: remaining });
  emit('pomodoro:pause', { remainingMs: remaining });
  await refreshHud();
  refreshBadge();
  return { ok: true, remainingMs: remaining };
}

export async function resume() {
  const current = await state();
  if (current.status !== 'paused') return { ok: false, error: '没有暂停中的番茄' };
  const endsAt = Date.now() + Math.max(0, current.remainingMs);
  await save({ status: 'focus', endsAt, remainingMs: 0 });
  scheduleAlarm(ALARM_END, endsAt);
  scheduleEvery(ALARM_TICK, 1);
  emit('pomodoro:start', { startedAt: Date.now(), endsAt, minutes: current.durationMin });
  setToast(`继续专注，还剩 ${clockText(endsAt - Date.now())}`, 4000);
  await refreshHud();
  refreshBadge();
  return { ok: true };
}

export async function stop({ silent = false } = {}) {
  clearStepTimer();
  cancelAlarm(ALARM_END);
  cancelAlarm(ALARM_STEP);
  cancelAlarm(ALARM_TICK);
  await save({ status: 'idle', step: '', stepEndsAt: 0, remainingMs: 0 });
  emit('pomodoro:idle');
  if (!silent) setToast('番茄钟已停', 3000);
  await refreshHud();
  refreshBadge();
  return { ok: true };
}

export async function startNext() {
  return start();
}

/* ---------- 阶段切换 ---------- */

async function finishFocus() {
  const cfg = await config();
  const current = await state();
  const minutes = current.durationMin || cfg.focusMin;
  const key = todayKey();

  if (cfg.sound) toolSound('success');
  const rounds = (current.dateKey === key ? current.roundsToday : 0) + 1;
  const isLong = rounds % cfg.longBreakEvery === 0;
  const breakMin = isLong
    ? pickMinutes(cfg.longBreakMin, cfg.longBreakMax, current.longBreakPick)
    : pickMinutes(cfg.breakMin, cfg.breakMax, current.breakPick);
  const startedAt = Date.now();
  const endsAt = startedAt + breakMin * 60000;

  toolNotify({
    id: `${ID}-focus-${Date.now()}`,
    title: '专注结束',
    message: isLong
      ? `这次 ${minutes} 分钟，接下来长休 ${breakMin} 分钟。`
      : `这次 ${minutes} 分钟，起来歇一会儿。`,
    buttons: [{ title: '跳过休息', command: 'skip-break' }, { title: '知道了' }],
    tool: ID,
    action: 'skip-break'
  });

  await save({
    status: 'break',
    startedAt,
    endsAt,
    durationMin: breakMin,
    breakPick: isLong ? current.breakPick : breakMin,
    longBreakPick: isLong ? breakMin : current.longBreakPick,
    longBreak: isLong,
    roundsToday: rounds,
    dateKey: key,
    step: '',
    stepEndsAt: 0,
    remainingMs: 0
  });

  scheduleAlarm(ALARM_END, endsAt);
  emit('pomodoro:break-start', { startedAt, endsAt, minutes: breakMin, longBreak: isLong });
  await beginStep('eye', 20000, { endsAt });
  refreshBadge();
}

async function finishBreak() {
  const cfg = await config();
  clearStepTimer();
  cancelAlarm(ALARM_STEP);
  cancelAlarm(ALARM_TICK);
  if (cfg.sound) toolSound('waiting');
  toolNotify({
    id: `${ID}-break-${Date.now()}`,
    title: '休息结束',
    message: cfg.autoStartNext ? '新的一轮已经开始。' : '准备好就再来一轮。',
    buttons: [{ title: '开始下一轮', command: 'start' }, { title: '稍后' }],
    tool: ID,
    action: 'start'
  });

  await save({ status: 'idle', step: '', stepEndsAt: 0, remainingMs: 0, longBreak: false });
  emit('pomodoro:idle');
  if (cfg.autoStartNext) {
    await start();
  } else {
    setToast('休息结束，想继续就点开始', 5000);
    await refreshHud();
    refreshBadge();
  }
}

/* ---------- 闹钟与唤醒补算 ---------- */

export async function onAlarm(slot) {
  if (slot === 'end') {
    const current = await state();
    if (current.status === 'break') {
      await finishBreak();
    } else if (current.status === 'focus') {
      await finishFocus();
    }
    return;
  }
  if (slot === 'step') {
    await advanceStep();
    return;
  }
  if (slot === 'tick') {
    await reconcile();
    refreshBadge();
  }
}

export async function reconcile() {
  const current = await state();
  const now = Date.now();
  if (current.status === 'focus' && current.endsAt && now >= current.endsAt) {
    await finishFocus();
    return;
  }
  if (current.status === 'break') {
    if (current.endsAt && now >= current.endsAt) {
      await finishBreak();
      return;
    }
    if (current.step && current.stepEndsAt && now >= current.stepEndsAt) {
      await advanceStep();
    }
  }
}

/* ---------- 对外描述 ---------- */

export async function hud() {
  const current = await state();
  if (current.status === 'focus') {
    return {
      pill: {
        kind: 'focus',
        label: '专注',
        endsAt: current.endsAt,
        durationMs: (current.durationMin || 0) * 60000
      }
    };
  }
  if (current.status === 'paused') {
    return {
      pill: {
        kind: 'focus',
        label: '已暂停',
        endsAt: 0,
        durationMs: 0,
        paused: true,
        text: clockText(current.remainingMs)
      }
    };
  }
  if (current.status === 'break') {
    if (current.step === 'eye' && current.stepEndsAt > Date.now()) {
      return {
        pill: {
          kind: 'eye',
          label: '远眺',
          endsAt: current.stepEndsAt,
          durationMs: 20000
        }
      };
    }
    if (current.step === 'stand' && current.stepEndsAt > Date.now()) {
      return {
        pill: {
          kind: 'stand',
          label: '起身',
          endsAt: current.stepEndsAt,
          durationMs: Math.max(20000, current.stepEndsAt - Date.now())
        }
      };
    }
    return {
      pill: {
        kind: 'break',
        label: current.longBreak ? '长休' : '休息',
        endsAt: current.endsAt,
        durationMs: (current.durationMin || 0) * 60000
      }
    };
  }
  return null;
}

export async function describe() {
  const cfg = await config();
  const current = await state();
  const base = {
    id: ID,
    name: '番茄钟',
    icon: '🍅',
    enabled: cfg.enabled,
    config: cfg,
    status: current.status,
    roundsToday: current.dateKey === todayKey() ? current.roundsToday : 0,
    fields: [
      { type: 'rangePair', label: '专注区间', minKey: 'focusMin', maxKey: 'focusMax', min: 5, max: 120, presets: [[20, 40], [25, 50]] },
      { type: 'rangePair', label: '短休区间', minKey: 'breakMin', maxKey: 'breakMax', min: 1, max: 60, presets: [[5, 10], [8, 12]] },
      { type: 'rangePair', label: '长休区间', minKey: 'longBreakMin', maxKey: 'longBreakMax', min: 5, max: 90, presets: [[15, 20], [20, 30]] },
      { type: 'number', key: 'longBreakEvery', label: '长休间隔', min: 2, max: 8, unit: '轮' },
      { type: 'toggle', key: 'autoStartNext', label: '休息结束自动下一轮' },
      { type: 'toggle', key: 'sound', label: '提示音' }
    ]
  };

  if (!cfg.enabled) {
    return { ...base, text: '已停用', primary: null };
  }
  if (current.status === 'focus') {
    return {
      ...base,
      text: `专注 ${clockText(current.endsAt - Date.now())} · 本次随机 ${current.durationMin} 分钟`,
      primary: 'pause',
      primaryText: '暂停'
    };
  }
  if (current.status === 'paused') {
    return {
      ...base,
      text: `已暂停 · 还剩 ${clockText(current.remainingMs)}`,
      primary: 'resume',
      primaryText: '继续'
    };
  }
  if (current.status === 'break') {
    return {
      ...base,
      text: current.step === 'eye'
        ? '远眺中'
        : current.step === 'stand'
          ? '起身中'
          : `${current.longBreak ? '长休' : '休息'} ${clockText(current.endsAt - Date.now())}`,
      primary: 'skip-break',
      primaryText: '跳过休息'
    };
  }
  return {
    ...base,
    text: `${cfg.focusMin}–${cfg.focusMax} 分钟随机，到点自动休息`,
    primary: 'start',
    primaryText: '开始专注'
  };
}

export const commands = {
  start,
  pause,
  resume,
  stop,
  'skip-break': async () => {
    const current = await state();
    if (current.status === 'break') {
      cancelAlarm(ALARM_STEP);
      clearStepTimer();
      return start();
    }
    return { ok: false, error: '现在不在休息' };
  }
};

export async function bootstrap() {
  const all = await getRuntimeAll();
  if (!all[ID]) await save(EMPTY);
  await reconcile();
  const current = await state();
  if (current.status === 'focus' || current.status === 'break') {
    scheduleEvery(ALARM_TICK, 1);
  }
  if (current.status === 'break' && current.step && current.stepEndsAt > Date.now()) {
    const remain = current.stepEndsAt - Date.now();
    if (remain <= 25000) {
      stepTimer = setTimeout(() => advanceStep().catch(() => {}), remain + 80);
    } else {
      scheduleAlarm(ALARM_STEP, current.stepEndsAt);
    }
  }
}

export default {
  id: ID,
  name: '番茄钟',
  icon: '🍅',
  defaults: DEFAULTS,
  sanitize,
  bootstrap,
  onAlarm,
  hud,
  describe,
  commands
};