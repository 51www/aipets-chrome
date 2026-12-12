/* 肩颈拉伸：独立 50 分钟节奏，番茄进入休息时顺带提醒一句。
   拉伸本身有 60 秒计时；和番茄 HUD 同时存在时让番茄优先，避免抢药丸。 */

import {
  cancelAlarm,
  clockLabel,
  getToolConfig,
  getToolState,
  on,
  patchToolState,
  refreshHud,
  scheduleAlarm,
  setAction,
  setToast,
  todayKey,
  toolNotify
} from './runtime.js';

const ID = 'stretch';
const ALARM_AT = 'tool:stretch:at';
const ALARM_STEP = 'tool:stretch:step';

export const DEFAULTS = {
  enabled: true,
  intervalMin: 50,
  durationSec: 60,
  followPomodoro: true
};

const EMPTY = {
  step: '',
  stepEndsAt: 0,
  stepDurationMs: 0,
  nextAt: 0,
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
  return {
    enabled: input.enabled !== false,
    intervalMin: Math.min(180, Math.max(15, Math.round(Number(input.intervalMin) || DEFAULTS.intervalMin))),
    durationSec: Math.min(300, Math.max(20, Math.round(Number(input.durationSec) || DEFAULTS.durationSec))),
    followPomodoro: input.followPomodoro !== false
  };
}

async function config() {
  return sanitize(await getToolConfig(ID, DEFAULTS));
}

async function pomodoroState() {
  return getToolState('pomodoro', { status: 'idle', endsAt: 0 });
}

async function scheduleNext({ from = Date.now() } = {}) {
  const cfg = await config();
  cancelAlarm(ALARM_AT);
  if (!cfg.enabled) {
    await save({ nextAt: 0 });
    return;
  }

  const pomo = await pomodoroState();
  // 和喝水错开两分钟，避免两个 toast 同一秒互相覆盖
  let target = Math.max(from, Date.now()) + cfg.intervalMin * 60000 + 2 * 60000;
  // 番茄正在专注/休息时，不插独立拉伸，等这一轮结束再排
  if (pomo.status === 'focus' || pomo.status === 'break') {
    target = Math.max(target, (pomo.endsAt || 0) + 60000);
  }
  await save({ nextAt: target });
  scheduleAlarm(ALARM_AT, target);
}

async function end() {
  cancelAlarm(ALARM_STEP);
  const current = await state();
  if (current.step !== 'stretch') return;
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

export async function start() {
  const cfg = await config();
  if (!cfg.enabled) return { ok: false, error: '拉伸已停用' };
  const pomo = await pomodoroState();
  if (pomo.status === 'focus' || pomo.status === 'break') {
    setToast('先把这一轮收完，再拉肩颈', 3500);
    return { ok: false, error: '番茄钟进行中' };
  }

  cancelAlarm(ALARM_STEP);
  const ms = cfg.durationSec * 1000;
  const endsAt = Date.now() + ms;
  await save({ step: 'stretch', stepEndsAt: endsAt, stepDurationMs: ms });
  setToast('肩颈拉伸：下巴回收 → 肩胛后收 → 手腕伸展', 12000);
  setAction('stand', { ms: Math.min(5000, ms) });
  toolNotify({
    id: `${ID}-${Date.now()}`,
    title: '拉一下肩颈',
    message: `${cfg.durationSec} 秒就够，跟着做三个动作。`,
    buttons: [{ title: '开始拉伸', command: 'start' }, { title: '跳过', command: 'skip' }],
    tool: ID,
    action: 'start'
  });
  await refreshHud();
  scheduleAlarm(ALARM_STEP, endsAt);
  return { ok: true, endsAt };
}

export async function skip() {
  cancelAlarm(ALARM_STEP);
  await save({ step: '', stepEndsAt: 0, stepDurationMs: 0 });
  await refreshHud();
  await scheduleNext();
  return { ok: true };
}

export async function onAlarm(slot) {
  if (slot === 'at') {
    const pomo = await pomodoroState();
    if (pomo.status === 'focus' || pomo.status === 'break') {
      await scheduleNext();
      return;
    }
    await start();
    return;
  }
  if (slot === 'step') await end();
}

export async function hud() {
  const current = await state();
  if (current.step !== 'stretch' || !current.stepEndsAt || current.stepEndsAt <= Date.now()) return null;
  const pomo = await pomodoroState();
  if (pomo.status === 'focus' || pomo.status === 'break') return null;
  return {
    pill: {
      kind: 'stretch',
      label: '拉伸',
      endsAt: current.stepEndsAt,
      durationMs: current.stepDurationMs || 60000
    }
  };
}

export async function describe() {
  const cfg = await config();
  const current = await state();
  const base = {
    id: ID,
    name: '肩颈拉伸',
    icon: '🧘',
    enabled: cfg.enabled,
    config: cfg,
    fields: [
      { type: 'number', key: 'intervalMin', label: '间隔', min: 15, max: 180, unit: '分钟' },
      { type: 'number', key: 'durationSec', label: '时长', min: 20, max: 300, unit: '秒' },
      { type: 'toggle', key: 'followPomodoro', label: '番茄休息时顺带提醒' }
    ]
  };
  if (!cfg.enabled) return { ...base, text: '已停用', primary: null };
  if (current.step === 'stretch') {
    return { ...base, text: '拉伸中 · 下巴回收、肩胛后收、手腕伸展', primary: 'skip', primaryText: '完成了' };
  }
  const next = current.nextAt ? ` · 下次 ${clockLabel(current.nextAt)}` : '';
  return {
    ...base,
    text: `今天 ${current.countToday || 0} 次${next}`,
    primary: 'start',
    primaryText: `拉 ${cfg.durationSec} 秒`
  };
}

export const commands = {
  start,
  skip
};

let wired = false;

export async function init() {
  if (wired) return;
  wired = true;
  on('pomodoro:break-start', () => {
    config().then((cfg) => {
      if (cfg.enabled && cfg.followPomodoro) setToast('休息时顺手拉一下肩颈', 7000);
    }).catch(() => {});
  });
}

export async function bootstrap() {
  const current = await state();
  if (current.step === 'stretch') {
    if (current.stepEndsAt > Date.now()) {
      scheduleAlarm(ALARM_STEP, current.stepEndsAt);
      return;
    }
    await end();
    return;
  }
  await scheduleNext();
}

export default {
  id: ID,
  name: '肩颈拉伸',
  icon: '🧘',
  defaults: DEFAULTS,
  sanitize,
  init,
  bootstrap,
  onAlarm,
  hud,
  describe,
  commands
};