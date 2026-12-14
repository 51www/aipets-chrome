/* 工具链自测：在 Node 里模拟 chrome.storage / alarms，跑一遍状态机。
   覆盖：番茄随机区间 → 结束进休息 → 远眺/起身/自由 → 收尾；微休息跟随；夜间提醒。 */

const store = {};
const alarms = new Map();
const notifications = [];
let hudLog = [];

function reset() {
  for (const key of Object.keys(store)) delete store[key];
  alarms.clear();
  notifications.length = 0;
  hudLog = [];
  runtime?.clearAction?.();
}

global.chrome = {
  storage: {
    local: {
      async get(defaults = {}) {
        const out = { ...defaults };
        for (const key of Object.keys(defaults)) {
          if (key in store) out[key] = store[key];
        }
        return out;
      },
      async set(patch = {}) {
        Object.assign(store, patch);
      }
    }
  },
  alarms: {
    create(name, info) {
      alarms.set(name, info);
    },
    async clear(name) {
      alarms.delete(name);
      return true;
    },
    onAlarm: { addListener() {} }
  },
  runtime: {
    lastError: null,
    async sendMessage() {}
  },
  notifications: {
    async create() {},
    async clear() {}
  }
};

const runtime = await import('../extension/tools/runtime.js');
const pomodoro = await import('../extension/tools/pomodoro.js');
const microbreak = await import('../extension/tools/microbreak.js');
const nightwrap = await import('../extension/tools/nightwrap.js');
const water = await import('../extension/tools/water.js');
const stretch = await import('../extension/tools/stretch.js');
const shutdown = await import('../extension/tools/shutdown.js');

runtime.setHudBuilder(async () => ({}));
runtime.setToolAdapters({
  sendHud(hud) {
    hudLog.push(hud);
  },
  notify(payload) {
    notifications.push(payload);
  },
  sound() {},
  refreshIndicators() {}
});

const results = [];
function lastActionName() {
  for (let i = hudLog.length - 1; i >= 0; i -= 1) {
    const name = hudLog[i]?.action?.name;
    if (name) return name;
  }
  return '';
}

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

function pad(value) {
  return String(value).padStart(2, '0');
}

async function testPomodoro() {
  reset();
  await runtime.replaceToolConfigs({
    pomodoro: { enabled: true, focusMin: 20, focusMax: 40, breakMin: 5, breakMax: 10, longBreakEvery: 4, longBreakMin: 15, longBreakMax: 25, autoStartNext: false },
    microbreak: { enabled: true, followPomodoro: true, intervalMin: 20, eyeSec: 20, standEnabled: true, standSec: 120 },
    nightwrap: { enabled: false },
    water: { enabled: false },
    stretch: { enabled: false },
    shutdown: { enabled: false }
  });

  const startResult = await pomodoro.start();
  const st = await runtime.getToolState('pomodoro');
  check('番茄开始后进入 focus', st.status === 'focus');
  check('随机时长落在 20–40 分钟', st.durationMin >= 20 && st.durationMin <= 40, `${st.durationMin} 分钟`);
  check('写入结束闹钟', alarms.has('tool:pomodoro:end'));
  check('写入每分钟 tick', alarms.has('tool:pomodoro:tick'));
  check('接口返回本次时长', startResult.ok === true && startResult.minutes === st.durationMin);

  // 模拟专注结束
  await runtime.patchToolState('pomodoro', { endsAt: Date.now() - 1000 });
  await pomodoro.reconcile();
  const brk = await runtime.getToolState('pomodoro');
  check('专注结束进入 break', brk.status === 'break');
  check('休息第一步是远眺', brk.step === 'eye');
  check('专注结束发了通知', notifications.some((item) => item.title === '专注结束'));

  let hud = await pomodoro.hud();
  check('远眺期间 HUD 显示远眺', hud?.pill?.kind === 'eye', hud?.pill?.label || '无');
  check('番茄远眺触发看远处动作', lastActionName() === 'gaze', lastActionName());

  // 远眺结束 → 起身
  await runtime.patchToolState('pomodoro', { stepEndsAt: Date.now() - 10 });
  await pomodoro.onAlarm('step');
  const stand = await runtime.getToolState('pomodoro');
  check('远眺结束切到起身', stand.step === 'stand');
  hud = await pomodoro.hud();
  check('起身期间 HUD 显示起身', hud?.pill?.kind === 'stand');
  check('番茄起身触发站起来动作', lastActionName() === 'stand', lastActionName());

  // 起身结束 → 自由休息
  await runtime.patchToolState('pomodoro', { stepEndsAt: Date.now() - 10 });
  await pomodoro.onAlarm('step');
  const free = await runtime.getToolState('pomodoro');
  check('起身结束进入自由休息', free.step === 'free');
  hud = await pomodoro.hud();
  check('自由休息显示休息倒计时', hud?.pill?.kind === 'break');

  // 休息结束 → 回 idle
  await runtime.patchToolState('pomodoro', { endsAt: Date.now() - 1000 });
  await pomodoro.onAlarm('end');
  const idle = await runtime.getToolState('pomodoro');
  check('休息结束回到 idle', idle.status === 'idle');
  check('休息结束发了通知', notifications.some((item) => item.title === '休息结束'));
  check('收尾后清掉 tick 闹钟', !alarms.has('tool:pomodoro:tick'));
}

async function testMicrobreakLinked() {
  reset();
  await runtime.replaceToolConfigs({
    pomodoro: { enabled: true, focusMin: 30, focusMax: 30, breakMin: 5, breakMax: 5 },
    microbreak: { enabled: true, followPomodoro: true, intervalMin: 20, eyeSec: 20, standEnabled: true },
    nightwrap: { enabled: false }
  });
  await microbreak.init();
  await pomodoro.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  check('番茄开始时排了块内微休息', alarms.has('tool:microbreak:at'));

  await microbreak.onAlarm('at');
  const micro = await runtime.getToolState('microbreak');
  check('微休息触发远眺', micro.step === 'eye');
  const hud = await microbreak.hud();
  check('微休息 HUD 接管药丸', hud?.pill?.kind === 'eye');

  await runtime.patchToolState('microbreak', { stepEndsAt: Date.now() - 1000 });
  const staleHud = await microbreak.hud();
  check('过期的远眺 HUD 不再显示', staleHud === null);
  const settled = await runtime.getToolState('microbreak');
  check('过期的远眺状态会被收掉', settled.step === '');

  // 番茄结束时微休息应该让路
  await runtime.patchToolState('pomodoro', { endsAt: Date.now() - 1000 });
  await pomodoro.reconcile();
  await new Promise((resolve) => setTimeout(resolve, 30));
  check('番茄进休息后不再排独立微休息', !alarms.has('tool:microbreak:at'));
}

async function testNightwrap() {
  reset();
  const now = new Date();
  const startMinutes = now.getHours() * 60 + now.getMinutes() - 2;
  const startTime = `${pad(Math.floor(startMinutes / 60))}:${pad(startMinutes % 60)}`;

  await runtime.replaceToolConfigs({
    pomodoro: { enabled: false },
    microbreak: { enabled: false },
    nightwrap: { enabled: true, startTime, notify: true, snoozeMin: 15, weekendRelaxMin: 0 }
  });
  await runtime.patchToolState('nightwrap', { lastActiveAt: Date.now() });

  const result = await nightwrap.commands.check();
  const st = await runtime.getToolState('nightwrap');
  check('活跃状态下触发夜间提醒', result.ok === true && st.level >= 1, JSON.stringify(st));
  check('夜间提醒已排下一次检查', alarms.has('tool:night:check'));
  const hud = await nightwrap.hud();
  check('夜间提醒带上困倦情绪', hud?.mood?.name === 'sleepy');
  check('夜间提醒触发困倦动作', lastActionName() === 'sleepy', lastActionName());

  // 不活跃时不再打扰
  await runtime.patchToolState('nightwrap', { lastActiveAt: Date.now() - 3 * 60 * 60 * 1000, level: 0 });
  await nightwrap.commands.check();
  const quiet = await runtime.getToolState('nightwrap');
  check('离开键盘后不提醒', quiet.level === 0);
}

async function testLongBreak() {
  reset();
  await runtime.replaceToolConfigs({
    pomodoro: {
      enabled: true, focusMin: 1, focusMax: 1, breakMin: 1, breakMax: 1,
      longBreakEvery: 2, longBreakMin: 15, longBreakMax: 15, autoStartNext: false
    },
    microbreak: { enabled: false },
    nightwrap: { enabled: false },
    water: { enabled: false },
    stretch: { enabled: false },
    shutdown: { enabled: false }
  });
  await runtime.replaceToolState({});

  await pomodoro.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await runtime.patchToolState('pomodoro', { endsAt: Date.now() - 10 });
  await pomodoro.reconcile();
  const first = await runtime.getToolState('pomodoro');
  check('第 1 轮是短休', first.status === 'break' && first.longBreak === false);

  await runtime.patchToolState('pomodoro', { endsAt: Date.now() - 10 });
  await pomodoro.onAlarm('end');
  await pomodoro.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await runtime.patchToolState('pomodoro', { endsAt: Date.now() - 10 });
  await pomodoro.reconcile();
  const second = await runtime.getToolState('pomodoro');
  check('第 2 轮触发长休', second.status === 'break' && second.longBreak === true);
  check('长休时长来自长休区间', second.durationMin === 15, `${second.durationMin} 分钟`);
}

async function testWater() {
  reset();
  const now = new Date();
  const start = `${pad(now.getHours())}:${pad(Math.max(0, now.getMinutes() - 1))}`;
  const end = `${pad(Math.min(23, now.getHours() + 1))}:${pad(now.getMinutes())}`;
  await runtime.replaceToolConfigs({
    pomodoro: { enabled: false },
    microbreak: { enabled: false },
    nightwrap: { enabled: false },
    water: { enabled: true, startTime: start, endTime: end, intervalMin: 15, goal: 6, notify: true },
    stretch: { enabled: false },
    shutdown: { enabled: false }
  });
  await runtime.patchToolState('water', { dateKey: runtime.todayKey(), countToday: 0 });
  await water.prompt();
  check('喝水提醒触发端杯动作', lastActionName() === 'drink', lastActionName());
  let st = await runtime.getToolState('water');
  check('喝水提醒排了下一次', st.nextAt > Date.now());
  await water.drink();
  st = await runtime.getToolState('water');
  check('喝水后今日计数 +1', st.countToday === 1);
  check('喝水发了通知', notifications.some((item) => item.title === '喝口水'));
  await water.snooze(10);
  st = await runtime.getToolState('water');
  check('喝水可稍后提醒', st.nextAt > Date.now() && st.nextAt <= Date.now() + 11 * 60000);
}

async function testStretch() {
  reset();
  await runtime.replaceToolConfigs({
    pomodoro: { enabled: false },
    microbreak: { enabled: false },
    nightwrap: { enabled: false },
    water: { enabled: false },
    stretch: { enabled: true, intervalMin: 50, durationSec: 20, followPomodoro: true },
    shutdown: { enabled: false }
  });
  await stretch.start();
  check('拉伸触发起身动作', lastActionName() === 'stand', lastActionName());
  let st = await runtime.getToolState('stretch');
  check('拉伸进入 stretch 状态', st.step === 'stretch');
  check('拉伸有结束闹钟', alarms.has('tool:stretch:step'));
  await runtime.patchToolState('stretch', { stepEndsAt: Date.now() - 10 });
  await stretch.onAlarm('step');
  st = await runtime.getToolState('stretch');
  check('拉伸结束计数 +1', st.step === '' && st.countToday === 1);
}

async function testShutdown() {
  reset();
  const now = new Date();
  const startMinutes = now.getHours() * 60 + now.getMinutes() - 2;
  const startTime = `${pad(Math.floor(startMinutes / 60))}:${pad(startMinutes % 60)}`;
  await runtime.replaceToolConfigs({
    pomodoro: { enabled: false },
    microbreak: { enabled: false },
    nightwrap: { enabled: false },
    water: { enabled: false },
    stretch: { enabled: false },
    shutdown: { enabled: true, startTime, notify: true, ritualMin: 2, weekendRelaxMin: 0 }
  });
  await runtime.patchToolState('shutdown', { doneDate: '' });
  const result = await shutdown.commands.check();
  check('下班时间到会提醒', result.ok === true);
  check('下班发了通知', notifications.some((item) => item.title === '该下班了'));
  check('下班提醒触发收包动作', lastActionName() === 'leave', lastActionName());
  await shutdown.commands.start();
  let st = await runtime.getToolState('shutdown');
  check('下班进入收尾倒计时', st.ritualEndsAt > Date.now());
  await shutdown.commands.complete();
  st = await runtime.getToolState('shutdown');
  check('完成收尾后记录当天', st.doneDate === runtime.todayKey());
}

async function testPick() {
  const picks = new Set();
  for (let i = 0; i < 200; i += 1) picks.add(runtime.pickMinutes(20, 40, null));
  const values = [...picks];
  check('随机区间覆盖两端', Math.min(...values) >= 20 && Math.max(...values) <= 40);
  check('随机不是常数', values.length > 5, `${values.length} 种取值`);
}

await testPick();
await testPomodoro();
await testMicrobreakLinked();
await testNightwrap();
await testLongBreak();
await testWater();
await testStretch();
await testShutdown();

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  process.exitCode = 1;
}