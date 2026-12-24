const sign = document.querySelector('#sign');
const connectionText = document.querySelector('#connectionText');
const closeButton = document.querySelector('#closePet');
const canvas = document.querySelector('#fx');
const petEl = document.querySelector('#pet');
const root = document.body;

const STATE_COPY = {
  idle: { label: '待机', sign: '待机中' },
  thinking: { label: '思考中', sign: '思考中' },
  running: { label: '工作中', sign: '工作中' },
  waiting: { label: '需要确认', sign: '等你处理' },
  success: { label: '任务完成', sign: '干得漂亮' },
  error: { label: '任务失败', sign: '出了点问题' }
};

const CAPTION_LINES = {
  thinking: ['让我想想…', '理一下思路', '马上就有答案'],
  running: ['开干啦！', '正在执行…', '嗒嗒嗒…'],
  waiting: ['等你确认～', '看一下这里', '需要你点点头']
};

const captionEl = document.querySelector('#caption');
const captionText = document.querySelector('#captionText');
let captionTimer = null;
let captionIndex = 0;
let captionSwapToken = 0;

// 进/出文字都走一次淡出淡入，避免气泡里的字硬跳
function paintCaption(text, fade) {
  if (!captionEl || !captionText) return;
  captionEl.classList.add('show');
  if (!fade) {
    captionText.classList.remove('swap');
    captionText.textContent = text;
    return;
  }
  const token = ++captionSwapToken;
  captionText.classList.add('swap');
  setTimeout(() => {
    if (token !== captionSwapToken) return;
    captionText.textContent = text;
    captionText.classList.remove('swap');
  }, 180);
}

// linesOverride 用于临时换词（喘气/擦汗），只给一行时不排轮播
function setCaption(state, linesOverride, fade = false) {
  if (captionTimer) {
    clearInterval(captionTimer);
    captionTimer = null;
  }

  const lines = Array.isArray(linesOverride) && linesOverride.length ? linesOverride : CAPTION_LINES[state];
  if (!captionEl || !captionText || !lines) {
    captionEl?.classList.remove('show');
    return;
  }

  captionIndex = 0;
  paintCaption(lines[0], fade);
  if (lines.length < 2) return;

  captionTimer = setInterval(() => {
    if (!captionText) return;
    captionIndex = (captionIndex + 1) % lines.length;
    paintCaption(lines[captionIndex], true);
  }, 3600);
}

const chromeApi = typeof chrome !== 'undefined' && chrome?.runtime?.id ? chrome : null;

/* ---------- 时间感知：早上/白天/黄昏/夜里 ---------- */

// 时段只改"气氛"，不改状态：色调偏冷、夜里更容易犯困、换时段打个招呼
const TIME_GREET = {
  dawn: '早上好～',
  day: '',
  dusk: '天黑啦，开个灯',
  night: '夜深了，早点休息'
};

let timeSlotName = '';
let timeTimer = null;
let greetTimer = null;
let forceHour = null;

function slotForHour(hour) {
  if (hour >= 5 && hour < 8) return 'dawn';
  if (hour >= 8 && hour < 18) return 'day';
  if (hour >= 18 && hour < 22) return 'dusk';
  return 'night';
}

// 夜里更容易困、眨眼更慢
function nightFactor() {
  if (timeSlotName === 'night') return 0.55;
  if (timeSlotName === 'dusk') return 0.8;
  return 1;
}

function showGreeting(text, ms = 3600) {
  if (!captionEl || !captionText || !text) return;
  if (captionTimer) {
    clearInterval(captionTimer);
    captionTimer = null;
  }
  captionText.classList.remove('swap');
  captionText.textContent = text;
  captionEl.classList.add('show');
  clearTimeout(greetTimer);
  greetTimer = setTimeout(() => {
    if (!CAPTION_LINES[state]) captionEl.classList.remove('show');
  }, ms);
}

function applyTime(announce = false, hour = new Date().getHours()) {
  const next = slotForHour(hour);
  if (next === timeSlotName) return;
  const first = !timeSlotName;
  timeSlotName = next;
  root.dataset.time = next;
  if (announce || first) {
    setTimeout(() => showGreeting(TIME_GREET[next], 3600), first ? 900 : 0);
  }
}

function startTime(hour) {
  applyTime(false, Number.isFinite(hour) ? hour : new Date().getHours());
  clearInterval(timeTimer);
  timeTimer = setInterval(() => applyTime(true), 60000);
}
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- 形象配置：连续尺寸（百分比）+ 三档动效强度 ---------- */

const SIZE_BASE = 166; // 100% 时的 --pet-size，即一期大小
const SIZE_MIN = 100;
const SIZE_MAX = 300;
const SIZE_STEP = 5;
const LEGACY_SIZES = { small: 100, medium: 115, large: 130 };

function normalizeSize(value) {
  const legacy = LEGACY_SIZES[String(value)];
  const numeric = Number(legacy ?? value);
  if (!Number.isFinite(numeric)) return SIZE_MIN;
  const clamped = Math.min(SIZE_MAX, Math.max(SIZE_MIN, numeric));
  return Math.round(clamped / SIZE_STEP) * SIZE_STEP;
}

const MOTION = {
  // quiet：只保留呼吸和眨眼；normal：加随机小动作；lively：动作更密
  quiet: { blink: [4200, 9000], act: null, doze: 45000 },
  normal: { blink: [2400, 6200], act: [6200, 12000], doze: 80000 },
  lively: { blink: [1700, 4300], act: [2600, 5600], doze: 150000 }
};

let petSize = SIZE_MIN;
let petMotion = 'normal';

function postNative(payload) {
  try {
    window.webkit?.messageHandlers?.pet?.postMessage(payload);
  } catch {
  }
}

function applyConfig(config) {
  if (!config || typeof config !== 'object') return;
  if (config.petSkin) root.dataset.skin = config.petSkin;
  applySize(config.petSize);
  applyMotion(config.petMotion);
}

/* 尺寸：写 --pet-size（宠物本体）和 --pet-k（固定 px 的文字气泡按比例放大） */
function applySize(next) {
  petSize = normalizeSize(next);
  const px = Math.round((SIZE_BASE * petSize) / 100);
  root.style.setProperty('--pet-size', `${px}px`);
  root.style.setProperty('--pet-k', String(petSize / 100));
  if (window.aipetsOverlay?.setSize) {
    window.aipetsOverlay.setSize(petSize);
  } else {
    postNative({ action: 'size', size: petSize });
  }
}

function applyMotion(next) {
  petMotion = MOTION[next] ? next : 'normal';
  root.dataset.motion = petMotion;
  if (window.KnightWarp) window.KnightWarp.setMotion(petMotion);
  scheduleBlink();
  scheduleAct();
}

/* ---------- 眼神跟随 ---------- */

let lastPoint = null;

function setLook(clientX, clientY) {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
  const rect = petEl?.getBoundingClientRect();
  if (!rect || !rect.width) return;

  const cx = rect.left + rect.width * 0.5;
  const cy = rect.top + rect.height * 0.42;
  const dx = clientX - cx;
  const dy = clientY - cy;
  const dist = Math.hypot(dx, dy) || 1;
  const reach = Math.min(1, dist / (rect.width * 0.9));
  const amp = 6 * reach;

  root.style.setProperty('--look-x', `${((dx / dist) * amp).toFixed(2)}px`);
  root.style.setProperty('--look-y', `${((dy / dist) * amp * 0.65).toFixed(2)}px`);

  // 轻微歪头：幅度压在 ±3.6deg，避免抢状态姿态
  const tilt = Math.max(-3.6, Math.min(3.6, (dx / (rect.width * 0.75)) * 3.6));
  root.style.setProperty('--look-tilt', `${tilt.toFixed(2)}deg`);

  if (dozing && lastPoint && Math.hypot(clientX - lastPoint.x, clientY - lastPoint.y) > 6) {
    wake('move');
  }
  lastPoint = { x: clientX, y: clientY };
}

/* ---------- 随机眨眼 ---------- */

let blinkTimer = null;

function scheduleBlink() {
  clearTimeout(blinkTimer);
  if (reduceMotion) return;
  const [min, max] = MOTION[petMotion].blink;
  const scale = timeSlotName === 'night' ? 1.4 : 1;
  blinkTimer = setTimeout(() => {
    blinkOnce();
    scheduleBlink();
  }, (min + Math.random() * (max - min)) * scale);
}

function blinkOnce() {
  if (dozing || document.hidden) return;
  if (!['idle', 'running', 'waiting'].includes(state)) return;
  root.classList.add('is-blinking');
  // 剑客的脸是整张位图，没有眼皮图层，交给形变场去压眼睛那一小块
  window.KnightWarp?.blink?.();
  setTimeout(() => root.classList.remove('is-blinking'), 210);
}

/* ---------- 待机微动作 ---------- */

const ACTIONS = [
  { name: 'glance', ms: 1520, weight: 4 },
  { name: 'ear', ms: 760, weight: 3 },
  { name: 'yawn', ms: 2120, weight: 1 },
  { name: 'stretch', ms: 1920, weight: 1 },
  { name: 'lick', ms: 1620, weight: 1 },
  { name: 'shake', ms: 920, weight: 1 }
];

let actTimer = null;
let actClear = null;
let lastAct = '';

function scheduleAct() {
  clearTimeout(actTimer);
  if (reduceMotion) return;
  const base = MOTION[petMotion].act;
  if (!base) return;
  // 越亲近，待机小动作越密
  const bond = bondLevel() >= 2 ? 0.8 : 1;
  const min = base[0] * bond;
  const max = base[1] * bond;
  actTimer = setTimeout(() => {
    maybeAct();
    scheduleAct();
  }, min + Math.random() * (max - min));
}

function maybeAct() {
  if (dozing || state !== 'idle' || document.hidden) return;
  const pool = ACTIONS.filter((item) => item.name !== lastAct);
  const total = pool.reduce((sum, item) => sum + item.weight, 0);
  let roll = Math.random() * total;
  let picked = pool[pool.length - 1];
  for (const item of pool) {
    roll -= item.weight;
    if (roll <= 0) {
      picked = item;
      break;
    }
  }
  playAct(picked.name, picked.ms);
}

function playAct(name, ms) {
  lastAct = name;
  root.dataset.act = name;
  clearTimeout(actClear);
  actClear = setTimeout(() => {
    if (root.dataset.act === name) delete root.dataset.act;
  }, ms);
}

/* ---------- 长时状态演进 ---------- */

const DWELL = {
  running: [18000, 45000],
  waiting: [12000],
  thinking: [30000]
};

let stateSince = Date.now();
let dwellTimer = null;
let dwellLocked = false;

function tickDwell() {
  if (dwellLocked) return;
  const marks = DWELL[state] || [];
  const age = Date.now() - stateSince;
  let level = 0;
  for (let i = 0; i < marks.length; i += 1) {
    if (age >= marks[i]) level = i + 1;
  }
  if (level > 0) {
    root.dataset.dwell = String(level);
  } else if (root.dataset.dwell) {
    delete root.dataset.dwell;
  }
}

/* ---------- 连续成功 ---------- */

let combo = 0;
let lastSuccessAt = 0;

/* ---------- 摸头亲密度 ---------- */

const PAT_KEY = 'aipets.pats';
const ACC_KEY = 'aipets.acc';
let pats = 0;
try {
  pats = Number(localStorage.getItem(PAT_KEY)) || 0;
} catch {
  pats = 0;
}
let lastPatAt = 0;
let patTimer = null;

// 摸头攒够次数解锁配饰（只记进度，不自动戴）
const ACC_UNLOCKS = [
  { cls: 'has-flower', at: 5, name: '小雏菊' },
  { cls: 'has-crown', at: 50, name: '小皇冠' }
];

// 配饰默认回到原始形象：攒够次数只留解锁记录，戴不戴由交互决定
// 以后要做「双击头部戴上 / 再双击摘下」这类交互，调 setPetAccessory 即可
const ACC_AUTO = false;
const ACC_WORN_KEY = 'aipets.accWorn';
let accWorn = {};
try {
  accWorn = JSON.parse(localStorage.getItem(ACC_WORN_KEY) || '{}') || {};
} catch {
  accWorn = {};
}

function announceUnlock(name) {
  fx.setMode('confetti');
  setTimeout(() => {
    fx.setMode(null);
  }, 2400);
  showGreeting(`解锁配饰：${name}`, 3400);
}

function bondLevel() {
  if (pats >= 50) return 3;
  if (pats >= 20) return 2;
  if (pats >= 5) return 1;
  return 0;
}

function applyBond() {
  const level = bondLevel();
  if (level > 0) {
    root.dataset.bond = String(level);
  } else if (root.dataset.bond) {
    delete root.dataset.bond;
  }

  let seen = {};
  try {
    seen = JSON.parse(localStorage.getItem(ACC_KEY) || '{}') || {};
  } catch {
    seen = {};
  }

  let fresh = '';
  for (const item of ACC_UNLOCKS) {
    const owned = pats >= item.at;
    // 默认只认手动佩戴；ACC_AUTO 打开时才会按次数自动戴上
    const shown = !!accWorn[item.cls] || (ACC_AUTO && owned);
    root.classList.toggle(item.cls, shown);
    if (ACC_AUTO && owned && !seen[item.cls]) {
      seen[item.cls] = 1;
      fresh = item.name;
    }
  }
  try {
    localStorage.setItem(ACC_KEY, JSON.stringify(seen));
  } catch {
  }

  try {
    localStorage.setItem(ACC_WORN_KEY, JSON.stringify(accWorn));
  } catch {
  }

  try {
    localStorage.setItem(PAT_KEY, String(pats));
  } catch {
  }

  if (fresh) announceUnlock(fresh);
}

let patTimes = [];
let comboTimer = null;

// 按点击位置分区：宠物盒子归一化后，上半是头顶，左右两侧是脸颊，中间是正脸
function patZoneFromPoint(clientX, clientY) {
  const rect = petEl?.getBoundingClientRect();
  if (!rect || !rect.width || !Number.isFinite(clientX)) return 'face';
  const nx = (clientX - rect.left) / rect.width;
  const ny = (clientY - rect.top) / rect.height;
  if (ny < 0.34) return 'top';
  if (ny > 0.64) return 'face';
  if (nx < 0.44) return 'left';
  if (nx > 0.56) return 'right';
  return 'face';
}

function pat(zone = 'face') {
  const now = Date.now();
  if (now - lastPatAt < 220) return;
  lastPatAt = now;
  pats += 1;
  applyBond();
  setMood('happy', 5000, true);

  if (dozing) wake('click');

  // 1.8 秒内连摸三下算一次连击
  patTimes = patTimes.filter((t) => now - t < 1800);
  patTimes.push(now);
  const comboHit = patTimes.length >= 3;
  if (comboHit) patTimes = [];

  root.classList.remove('is-patted', 'pat-left', 'pat-right', 'pat-combo');
  void root.offsetWidth;
  if (zone === 'left') root.classList.add('pat-left');
  else if (zone === 'right') root.classList.add('pat-right');
  else root.classList.add('is-patted');
  if (comboHit) root.classList.add('pat-combo');

  clearTimeout(patTimer);
  patTimer = setTimeout(() => {
    root.classList.remove('is-patted', 'pat-left', 'pat-right');
  }, 1150);

  clearTimeout(comboTimer);
  if (comboHit) {
    comboTimer = setTimeout(() => root.classList.remove('pat-combo'), 1500);
  }

  window.parent?.postMessage?.({ type: 'aipets-pet', pats, bond: bondLevel(), zone, combo: comboHit }, '*');
}

/* ---------- 打瞌睡 / 惊醒 ---------- */

let dozing = false;
let idleSince = Date.now();
let dozeTimer = null;

function checkDoze() {
  clearInterval(dozeTimer);
  dozeTimer = setInterval(() => {
    if (dozing || state !== 'idle' || document.hidden) return;
    const limit = MOTION[petMotion].doze * nightFactor();
    if (Date.now() - idleSince < limit) return;
    doze();
  }, 3000);
}

function doze() {
  if (dozing) return;
  dozing = true;
  if (root.dataset.act) delete root.dataset.act;
  root.dataset.dozing = '1';
  applyPose();
  if (sign) sign.textContent = '睡着了';
}

function wake(reason = 'state') {
  if (!dozing) return;
  dozing = false;
  delete root.dataset.dozing;
  applyPose();
  idleSince = Date.now();
  if (sign) sign.textContent = STATE_COPY[state]?.sign || '待机中';
  if (reason === 'move' || reason === 'click') playAct('wake', 820);
  setMood('curious', 3500);
}

/* ---------- 情绪层：和状态解耦 ---------- */

// 状态决定"在干什么"，情绪决定"心情怎么样"。情绪只改腮红、光环、眉毛、尾巴节奏，
// 不碰姿态相关的 transform，所以可以在任何状态上叠加。
const MOOD_LEVEL = { neutral: 0, sleepy: 1, curious: 2, happy: 3, down: 3 };

let moodName = 'neutral';
let moodUntil = 0;
let moodTimer = null;

function applyMood(name) {
  moodName = name;
  if (name === 'neutral') {
    if (root.dataset.mood) delete root.dataset.mood;
  } else {
    root.dataset.mood = name;
  }
  applyPose();
}

/* ---------- 剑客立绘姿态：状态映射到贴图 ---------- */
// 剑客皮肤不再用矢量骨架，姿态由 data-pose 选一张透明底立绘，CSS 负责交叉淡入与微动作。

// 三个补充姿态：拔刀（任务刚起手）/ 守候（待机久了收刀 standby）
// 时间点全部挂在"犯困阈值"上：待机到阈值的一半开始守候。
let poseHold = null;          // { name, until }：临时姿态，优先于状态
let prevPoseState = null;     // 上一次的状态，用来判断"刚从待机起手"
let sitAt = 0;                // 下一次夜里坐下歇口气的时间点
let lookbackAt = 0;             // 下一次回头看一眼的时间点
let idleVarTimer = null;

function holdPose(name, ms) {
  poseHold = { name, until: Date.now() + ms };
}

/* ---------- 工作久了停下来喘口气 ----------
   真实场景里一次任务会跑十几分钟，一直匀速前冲像个跑步机贴纸。
   所以进入工作态后隔一段时间插一段 4 秒左右的停顿，两种换着来：
   弯腰撑膝喘气 / 抬手擦汗——都是单独的立绘帧，切换走交叉淡入，
   形变只负责急促呼吸和汗珠，结束再淡回跑的姿势。中途状态变了就立刻收。 */
const FATIGUE_FIRST = [20000, 40000];  // 进入工作后第一次
const FATIGUE_NEXT = [55000, 95000];   // 之后每次的间隔
const FATIGUE_POSES = ['pant', 'wipe']; // 交替出现，别老是一个动作
// 换姿势的同时气泡里的词也要跟着换，不然"正在执行…"配着弯腰喘气很脱节
const FATIGUE_CAPTION = { pant: ['喘口气…'], wipe: ['擦把汗…'] };
let fatigueFlip = 0;
let fatiguePose = null;
let fatigueAt = 0;
let fatigueBusy = false;
let fatigueTimer = null;
let fatigueTick = null;

function scheduleFatigue([lo, hi]) {
  fatigueAt = Date.now() + lo + Math.random() * (hi - lo);
}

function endFatigue() {
  clearTimeout(fatigueTimer);
  fatigueTimer = null;
  fatigueBusy = false;
  delete root.dataset.fatigue;
  // 让姿态从"喘气/擦汗"淡回当前状态该有的样子
  if (fatiguePose) {
    if (poseHold && poseHold.name === fatiguePose) poseHold = null;
    fatiguePose = null;
    applyPose();
    // 词也淡回工作态那几句
    setCaption(state, null, true);
  }
  if (window.KnightWarp) window.KnightWarp.setFatigue(0);
}

// ms 可传，自测时想看清楚就拉长一点；force 供 demo 在任意状态直接摆出来
// pose 指定这一轮用哪张（'pant' / 'wipe'），默认两张轮着来
function playFatigue(ms = 4200, force = false, pose) {
  if (fatigueBusy || document.hidden || dozing) return false;
  if (!force && state !== 'running') return false;
  fatigueBusy = true;
  fatiguePose = pose === 'pant' || pose === 'wipe' ? pose : FATIGUE_POSES[fatigueFlip++ % 2];

  root.dataset.fatigue = '1';
  holdPose(fatiguePose, ms);
  applyPose();
  // 气泡同步换成这一下的动作词，说完淡回工作态那几句
  if (state === 'running') setCaption('running', FATIGUE_CAPTION[fatiguePose], true);
  // 立绘已经弯下腰了，形变这边只补一点急促的胸腹起伏，别叠成两层弯腰
  if (window.KnightWarp) window.KnightWarp.setFatigue(0.3);

  clearTimeout(fatigueTimer);
  fatigueTimer = setTimeout(() => {
    endFatigue();
    scheduleFatigue(FATIGUE_NEXT);
  }, ms);
  return true;
}

function idleVariant() {
  if (state !== 'idle' || dozing || document.hidden) return 'idle';
  const now = Date.now();
  const limit = MOTION[petMotion].doze * nightFactor();
  if (now - idleSince < limit * 0.5) return 'idle';
  // 夜里守着也没事干：偶尔铺开衣摆坐一会儿，坐 9 秒自己起身
  if (timeSlotName === 'night' && now >= sitAt) {
    sitAt = now + limit * 0.25 + Math.random() * limit * 0.2;
    holdPose('sit', 9000);
  }
  // 守候时偶尔回头看一眼别处，再转回来——比一直在正面待机有活气
  if (now >= lookbackAt) {
    lookbackAt = now + 20000 + Math.random() * 16000;
    holdPose('lookback', 1200);
  }
  return 'sheath';
}

function applyPose() {
  // 起手拔刀：从待机切到干活时先给一个 1.2s 的拔刀姿态，比直接跳奔跑自然
  if (prevPoseState === 'idle' && (state === 'thinking' || state === 'running') && !dozing) {
    holdPose('draw', 1200);
  }
  // 任务失败之后别立刻站直：先蹲下抱膝缓 6 秒，把"没成"的余韵留住
  if (prevPoseState === 'error' && (state === 'idle' || state === 'waiting') && !dozing) {
    holdPose('crouch', 6000);
  }
  // 进出工作态：排上 / 收掉喘息
  if (state === 'running' && prevPoseState !== 'running') scheduleFatigue(FATIGUE_FIRST);
  if (state !== 'running' && fatigueBusy) endFatigue();
  prevPoseState = state;

  let pose = 'idle';
  if (state === 'thinking') pose = 'think';
  else if (state === 'running') pose = 'run';
  else if (state === 'success') pose = 'win';
  else if (state === 'error') pose = 'sad';
  else if (state === 'waiting') pose = 'wave';
  // activity 只在状态默认姿态上做叠加：比如 running + read → 坐下翻看
  if (activity && ACTIVITY_POSE[activity]) pose = ACTIVITY_POSE[activity];
  if (pose === 'idle') pose = idleVariant();
  if (poseHold && Date.now() < poseHold.until && !dozing) pose = poseHold.name;
  else if (poseHold) poseHold = null;
  if (dozing && (pose === 'idle' || pose === 'sheath' || pose === 'sit' || pose === 'crouch' || pose === 'lookback')) pose = 'doze';
  if (root.dataset.pose !== pose) root.dataset.pose = pose;
  // 皮肤形变单独隔离：个别 WebView 里 WebGL/贴图测量可能抛错，
  // 绝不能让它中断 setState 后续的烟花与回待机定时器
  if (window.KnightWarp) {
    try {
      window.KnightWarp.setPose(pose);
    } catch (error) {
      console.warn('[pet] KnightWarp.setPose 失败，降级为静态贴图：', error);
    }
  }
}

// ms > 0 表示持续时长；force 用于覆盖更高级别的情绪（比如被摸头时立刻开心）
function setMood(name, ms = 0, force = false) {
  const next = MOOD_LEVEL[name] === undefined ? 'neutral' : name;
  const now = Date.now();
  const active = moodUntil > now;
  if (!force && active && MOOD_LEVEL[next] < MOOD_LEVEL[moodName]) return;
  moodUntil = ms ? now + ms : 0;
  applyMood(next);
}

// 没有临时情绪时的底噪：等待时好奇、待太久犯困、熟了以后默认开心
function baselineMood() {
  if (dozing) return 'sleepy';
  if (state === 'waiting') return 'curious';
  if (state === 'thinking' || state === 'running') return 'neutral';
  if (state === 'idle' && Date.now() - idleSince > (timeSlotName === 'night' ? 20000 : 45000)) return 'sleepy';
  if (bondLevel() >= 2) return 'happy';
  return 'neutral';
}

function refreshMood() {
  if (moodUntil && Date.now() < moodUntil) return;
  moodUntil = 0;
  applyMood(baselineMood());
}

function startMood() {
  clearInterval(moodTimer);
  moodUntil = 0;
  applyMood(baselineMood());
  moodTimer = setInterval(refreshMood, 1000);
}

/* ---------- 来源标签：等待 / 成功 / 失败时显示 3~5 个字，标出是哪个智能体在调用 ---------- */
const sourceTagEl = document.querySelector('#sourceTag');
const SOURCE_TAG_STATES = new Set(['waiting', 'success', 'error']);

function setSourceTag(state, label) {
  if (!sourceTagEl) return;
  const raw = (label || '').trim();
  // 中文按 5 个字收，纯英文/数字放宽到 10 个字符，避免 "Cursor" 被截成 "Curso"
  const limit = /^[\x20-\x7e]+$/.test(raw) ? 10 : 5;
  const text = raw.slice(0, limit);
  if (!text || !SOURCE_TAG_STATES.has(state)) {
    sourceTagEl.classList.remove('show');
    return;
  }
  sourceTagEl.textContent = text;
  sourceTagEl.classList.add('show');
}

function send(message) {
  if (!chromeApi) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      chromeApi.runtime.sendMessage(message, (response) => {
        void chromeApi.runtime.lastError;
        resolve(response);
      });
    } catch {
      resolve(null);
    }
  });
}

let state = 'idle';
let successTimer = null;
let holdState = false;

/* ---------- activity 子状态：主状态不变，说明「具体在干什么」 ----------
   由 /notify 的 activity 字段带过来（hook 按事件 / 工具名推断），不带就清掉。 */
let activity = '';
let activityTimer = null;
const ACTIVITIES = new Set([
  'session', 'plan',
  'read', 'write', 'command', 'web', 'subagent', 'mcp',
  'ask', 'permission', 'review',
  'compact', 'task', 'done', 'bye'
]);
// 一次性动作：演完自动收回（会话开始、子任务完成、压缩整理、会话结束）
const TRANSIENT_ACTIVITY = { session: 1800, task: 2000, compact: 2600, bye: 3000 };
// 剑客皮肤：activity 覆盖状态默认姿态
const ACTIVITY_POSE = {
  session: 'wave',
  plan: 'think',
  read: 'sit',
  write: 'run',
  command: 'run',
  web: 'lookback',
  subagent: 'draw',
  mcp: 'run',
  ask: 'wave',
  permission: 'wave',
  review: 'wave',
  compact: 'wipe',
  task: 'win',
  done: 'win',
  bye: 'leave'
};
// 气泡里按 activity 换词，比只写「正在执行…」更贴切
const ACTIVITY_CAPTION = {
  session: ['开始干活啦～', '会话已启动'],
  plan: ['让我想想…', '理一下思路'],
  read: ['翻开看看…', '读一下文件…'],
  write: ['开干啦！', '正在执行…', '嗒嗒嗒…'],
  command: ['跑个命令…', '终端执行中…'],
  web: ['查查资料…', '上网找找…'],
  subagent: ['叫上帮手…', '分头去办…'],
  mcp: ['调用工具…'],
  ask: ['想问问你…'],
  permission: ['等你授权…', '等你确认～'],
  review: ['等你过目…', '看一下这里'],
  compact: ['整理一下记忆…'],
  task: ['这块完事了！', '搞定一小步'],
  bye: ['先收工啦～', '回头见']
};

/* 状态切换时的过渡动作：给 #pet 一段几百毫秒的形变，避免"啪"地一下换姿势 */
const TRANSITIONS = {
  idle: 'settle',
  thinking: 'lift',
  running: 'hop',
  waiting: 'nudge',
  success: 'pop',
  error: 'sag'
};

let transTimer = null;
let booted = false;

/* ---------- 进度环：脚下弧线，只有思考/执行时才有意义 ---------- */
const BUSY_STATES = new Set(['thinking', 'running']);
let progressTimer = null;

function clearProgress() {
  if (progressTimer) {
    clearTimeout(progressTimer);
    progressTimer = null;
  }
  delete root.dataset.prog;
}

function setProgress(value) {
  if (progressTimer) {
    clearTimeout(progressTimer);
    progressTimer = null;
  }
  if (!BUSY_STATES.has(state)) {
    delete root.dataset.prog;
    return;
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(numeric) && value !== null && value !== undefined) {
    // 允许传 0~1 的小数或 0~100 的百分数
    const pct = Math.max(0, Math.min(100, numeric <= 1 ? numeric * 100 : numeric));
    root.style.setProperty('--prog', String(Math.round(pct * 10) / 10));
    root.dataset.prog = 'on';
  } else if (state === 'running') {
    // 执行中没带进度：转一段固定弧，比空着好读；思考态已经有问号了，不再叠
    root.dataset.prog = 'indeterminate';
  } else {
    delete root.dataset.prog;
  }
}

/* ---------- 任务类型道具：按在干什么浮一个小图标 ---------- */
const PROP_KINDS = new Set(['code', 'write', 'search', 'chat']);

// 和光环的位置打架，默认不再显示；代码和素材保留，demo 页仍可强制打开
const PROP_ENABLED = false;

function setProp(kind, force = false) {
  if (!PROP_ENABLED && !force) {
    delete root.dataset.prop;
    return;
  }
  if (kind && PROP_KINDS.has(kind) && (force || BUSY_STATES.has(state))) {
    root.dataset.prop = kind;
  } else {
    delete root.dataset.prop;
  }
}

function playTransition(next) {
  const kind = TRANSITIONS[next];
  if (!kind || !booted) return;
  delete root.dataset.trans;
  void root.offsetWidth;
  root.dataset.trans = kind;
  clearTimeout(transTimer);
  transTimer = setTimeout(() => {
    if (root.dataset.trans === kind) delete root.dataset.trans;
  }, 620);
}

function setState(next, options = {}) {
  const prev = state;
  state = STATE_COPY[next] ? next : 'idle';
  if (successTimer) {
    clearTimeout(successTimer);
    successTimer = null;
  }

  // activity 子状态：可选，未知值直接忽略；不带就清空，避免粘在上一个动作上
  const nextActivity = typeof options?.activity === 'string' && ACTIVITIES.has(options.activity)
    ? options.activity
    : '';
  activity = nextActivity;
  if (activityTimer) {
    clearTimeout(activityTimer);
    activityTimer = null;
  }
  if (activity) {
    root.dataset.activity = activity;
    const holdMs = TRANSIENT_ACTIVITY[activity];
    if (holdMs) {
      activityTimer = setTimeout(() => {
        if (activity !== nextActivity) return;
        activity = '';
        activityTimer = null;
        delete root.dataset.activity;
        applyPose();
        setCaption(state, null, true);
      }, holdMs);
    }
  } else if (root.dataset.activity) {
    delete root.dataset.activity;
  }

  // 连续成功：120 秒内再次成功算一次连击
  if (state === 'success') {
    const now = Date.now();
    combo = now - lastSuccessAt < 120000 ? combo + 1 : 1;
    lastSuccessAt = now;
    root.dataset.combo = String(Math.min(combo, 5));
  } else if (root.dataset.combo) {
    delete root.dataset.combo;
  }

  root.dataset.state = state;
  applyPose();

  // 关键副作用提前执行：烟花与回待机不依赖任何 DOM 细节，
  // 先跑一遍，避免后面任一 UI 更新抛错把它们吞掉
  fx.setMode(
    state === 'success'
      ? combo >= 3
        ? 'confetti'
        : 'fireworks'
      : state === 'running'
        ? 'dust'
        : null
  );
  if (state === 'success' && !holdState) {
    successTimer = setTimeout(() => setState('idle'), 10000);
  }

  if (sign) {
    sign.textContent = state === 'success' && combo >= 2 ? `连击 ×${combo}` : STATE_COPY[state].sign;
  }
  setCaption(state, activity && ACTIVITY_CAPTION[activity] ? ACTIVITY_CAPTION[activity] : undefined);
  setSourceTag(state, typeof options?.label === 'string' ? options.label : '');
  setProp(typeof options?.prop === 'string' ? options.prop : '', false);

  // 进度环：干活时按进度扫，收尾时填满一下再收
  if (state === 'success') {
    root.style.setProperty('--prog', '100');
    delete root.dataset.prop;
    root.dataset.prog = 'done';
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = setTimeout(() => {
      progressTimer = null;
      delete root.dataset.prog;
    }, 1500);
  } else if (state === 'thinking' || state === 'running') {
    setProgress(options?.progress);
  } else {
    clearProgress();
  }

  onStateChange();

  if (prev !== state) playTransition(state);

  if (state === 'success') setMood('happy', 9000);
  else if (state === 'error') setMood('down', 8000);
  else if (state === 'waiting') setMood('curious', 6000);
}

function onStateChange() {
  idleSince = Date.now();
  stateSince = Date.now();
  dwellLocked = false;
  lastPoint = null;
  if (root.dataset.act) delete root.dataset.act;
  tickDwell();
  wake('state');
}

/* ---------- 粒子：烟花 / 脚底尘土 ---------- */

const fx = (() => {
  if (!canvas) return { setMode() {} };
  const ctx = canvas.getContext('2d');
  if (!ctx) return { setMode() {} };

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let width = 0;
  let height = 0;
  let mode = null;
  let particles = [];
  let lastSpawn = 0;
  let raf = 0;
  let lastTime = 0;

  const FIREWORK_COLORS = ['#ffcf5c', '#7cba72', '#f79aa4', '#7fc8f8', '#ffa869'];

  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = rect.width;
    height = rect.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function burst(x, y) {
    const color = FIREWORK_COLORS[Math.floor(Math.random() * FIREWORK_COLORS.length)];
    const color2 = FIREWORK_COLORS[Math.floor(Math.random() * FIREWORK_COLORS.length)];
    const count = 26 + Math.floor(Math.random() * 10);
    for (let i = 0; i < count; i += 1) {
      const angle = (Math.PI * 2 * i) / count + Math.random() * 0.24;
      const speed = 0.9 + Math.random() * 1.9;
      particles.push({
        kind: 'spark',
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: 1,
        decay: 0.008 + Math.random() * 0.008,
        size: 2 + Math.random() * 2.2,
        color: Math.random() > 0.35 ? color : color2
      });
    }
    particles.push({
      kind: 'flash',
      x,
      y,
      vx: 0,
      vy: 0,
      life: 1,
      decay: 0.05,
      size: 6,
      color
    });
  }

  function puff(x, y) {
    particles.push({
      kind: 'dust',
      x: x + (Math.random() - 0.5) * 6,
      y: y + (Math.random() - 0.5) * 3,
      vx: (Math.random() - 0.5) * 0.4 - 0.5,
      vy: -0.25 - Math.random() * 0.35,
      life: 1,
      decay: 0.034,
      size: 1.8 + Math.random() * 2.2,
      color: 'rgba(214, 181, 152, 0.62)'
    });
  }

  function step(now) {
    const dt = lastTime ? Math.min(now - lastTime, 48) : 16;
    lastTime = now;
    const k = dt / 16;

    if (mode === 'fireworks' && now - lastSpawn > 620) {
      lastSpawn = now;
      const zones = [
        [0.2, 0.16],
        [0.8, 0.18],
        [0.5, 0.1],
        [0.16, 0.46],
        [0.84, 0.48]
      ];
      const [zx, zy] = zones[Math.floor(Math.random() * zones.length)];
      burst(
        width * zx + (Math.random() - 0.5) * 18,
        height * zy + (Math.random() - 0.5) * 16
      );
    }

    if (mode === 'dust' && now - lastSpawn > 110) {
      lastSpawn = now;
      const baseX = width * 0.5;
      const baseY = height - 40;
      puff(baseX - 30 + (Math.random() - 0.5) * 8, baseY);
      puff(baseX + 30 + (Math.random() - 0.5) * 8, baseY);
    }

    if (mode === 'confetti' && now - lastSpawn > 110) {
      lastSpawn = now;
      for (let i = 0; i < 3; i += 1) {
        particles.push({
          kind: 'confetti',
          x: Math.random() * width,
          y: -10,
          vx: (Math.random() - 0.5) * 0.7,
          vy: 0.9 + Math.random() * 0.8,
          rot: Math.random() * Math.PI,
          vr: (Math.random() - 0.5) * 0.22,
          life: 1,
          decay: 0.0045,
          size: 2.6 + Math.random() * 2.6,
          color: FIREWORK_COLORS[Math.floor(Math.random() * FIREWORK_COLORS.length)]
        });
      }
    }

    ctx.clearRect(0, 0, width, height);

    particles = particles.filter((p) => p.life > 0);
    for (const p of particles) {
      p.x += p.vx * k;
      p.y += p.vy * k;
      p.life -= p.decay * k;

      if (p.kind === 'spark') {
        p.vx *= 0.985;
        p.vy = p.vy * 0.985 + 0.028 * k;
      } else if (p.kind === 'dust') {
        p.vx *= 0.97;
        p.vy -= 0.004 * k;
      } else if (p.kind === 'confetti') {
        p.rot += p.vr * k;
        p.vx += Math.sin((p.y + p.x) * 0.02) * 0.004 * k;
      }

      const alpha = Math.max(0, Math.min(1, p.life));
      if (p.kind === 'flash') {
        const r = p.size + (1 - p.life) * 9;
        const glow = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
        glow.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
        glow.addColorStop(0.45, p.color);
        glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.globalAlpha = alpha;
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;
      if (p.kind === 'confetti') {
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillRect(-p.size / 2, -p.size * 0.7, p.size, p.size * 1.4);
        ctx.restore();
        continue;
      }
      if (p.kind === 'spark') {
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 6;
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * (p.kind === 'dust' ? 1 + (1 - p.life) * 1.4 : 1), 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
    ctx.globalAlpha = 1;

    if (particles.length || mode) {
      raf = requestAnimationFrame(step);
    } else {
      raf = 0;
      lastTime = 0;
      ctx.clearRect(0, 0, width, height);
    }
  }

  function start() {
    if (!raf) {
      lastTime = 0;
      raf = requestAnimationFrame(step);
    }
  }

  function stop() {
    if (!raf && !particles.length) {
      ctx.clearRect(0, 0, width, height);
    }
  }

  resize();
  window.addEventListener('resize', () => {
    resize();
  });

  return {
    setMode(next) {
      mode = next;
      if (mode) {
        lastSpawn = -9999;
        start();
      } else {
        stop();
      }
    }
  };
})();

/* ---------- 启动 ---------- */

function startBehaviors() {
  applyBond();
  startMood();
  startTime(forceHour);
  stateSince = Date.now();
  tickDwell();
  clearInterval(dwellTimer);
  dwellTimer = setInterval(tickDwell, 1000);

  document.querySelector('#patZone')?.addEventListener('click', (event) => {
    pat(patZoneFromPoint(event.clientX, event.clientY));
  });

  if (reduceMotion) {
    root.dataset.motion = 'quiet';
    return;
  }
  idleSince = Date.now();
  scheduleBlink();
  scheduleAct();
  checkDoze();
  // 待机变体（收刀守候 / 坐下 / 回头）不是状态切换触发的，得自己轮询
  clearInterval(idleVarTimer);
  idleVarTimer = setInterval(() => {
    if (state === 'idle' && !document.hidden) applyPose();
  }, 1200);

  // 工作喘息同理：只在工作态里跑，一秒看一眼到点没有
  clearInterval(fatigueTick);
  fatigueTick = setInterval(() => {
    if (state !== 'running' || document.hidden || dozing) return;
    if (!fatigueBusy && fatigueAt && Date.now() >= fatigueAt) playFatigue();
  }, 1000);

  document.addEventListener('mousemove', (event) => {
    setLook(event.clientX, event.clientY);
  }, { passive: true });

  petEl?.addEventListener('pointerdown', () => wake('click'));

  window.aipetsOverlay?.onCursor?.((point) => {
    setLook(Number(point?.x), Number(point?.y));
  });

  booted = true;
}

async function load() {
  const params = new URLSearchParams(location.search);
  if (params.get('float') === '1') {
    root.dataset.float = '1';
  }

  const previewState = params.get('state');
  const previewActivity = params.get('activity');

  if (chromeApi) {
    const [stateResponse, statusResponse] = await Promise.all([
      send({ type: 'GET_STATE' }),
      send({ type: 'GET_PET_STATE' })
    ]);

    if (stateResponse?.ok) {
      applyConfig(stateResponse.config);
    }

    if (statusResponse?.ok) {
      setState(statusResponse.state, {
        label: statusResponse.label,
        progress: statusResponse.progress,
        prop: statusResponse.prop
      });
      if (connectionText) connectionText.textContent = statusResponse.connected ? '已连接' : '未连接';
      if (statusResponse.hud) window.setToolHud(statusResponse.hud);
    }
  }

  if (params.get('size')) applySize(params.get('size'));
  if (params.get('motion')) applyMotion(params.get('motion'));
  if (params.get('skin')) root.dataset.skin = params.get('skin');
  if (params.get('hour')) forceHour = Number(params.get('hour'));

  if (previewState || previewActivity) {
    holdState = true;
    setState(previewState || 'running', { activity: previewActivity || '' });
    if (connectionText) connectionText.textContent = '预览';
  }

  startBehaviors();
}

closeButton?.addEventListener('click', async () => {
  try {
    window.webkit?.messageHandlers?.pet?.postMessage({ action: 'close' });
  } catch {
  }
  await send({ type: 'CLOSE_PET' });
  window.close();
});

if (chromeApi) {
  chromeApi.runtime.onMessage.addListener((message) => {
    if (message?.type === 'PET_STATE') {
      setState(message.state, {
        label: message.label,
        progress: message.progress,
        prop: message.prop,
        activity: message.activity
      });
    }

    if (message?.type === 'STATE_UPDATED' && message.task?.state) {
      setState(message.task.state, {
        label: message.task.label,
        progress: message.task.progress,
        prop: message.task.prop,
        activity: message.task.activity
      });
    }

    if (message?.type === 'CONFIG_UPDATED' && message.config) {
      applyConfig(message.config);
    }

    if (message?.type === 'CONNECTION_CHANGED' && connectionText) {
      connectionText.textContent = message.connected ? '已连接' : '未连接';
    }

    if (message?.type === 'TOOL_HUD') {
      window.setToolHud(message.hud || {});
    }
  });
}

/* macOS WKWebView 壳没有 app-region，改由脚本把拖拽位移转发给原生窗口 */
const nativeShell = window.webkit?.messageHandlers?.pet;
if (nativeShell) {
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  petEl?.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    event.preventDefault();
  });

  window.addEventListener('mousemove', (event) => {
    if (!dragging) return;
    nativeShell.postMessage({
      action: 'drag',
      dx: event.clientX - lastX,
      dy: event.clientY - lastY
    });
    lastX = event.clientX;
    lastY = event.clientY;
  });

  window.addEventListener('mouseup', () => {
    dragging = false;
  });
}

/* ---------- 工具 HUD：番茄 / 远眺倒计时 + 一次性提示 ---------- */

const toolPillEl = document.querySelector('#toolPill');
const toolPillLabel = document.querySelector('#toolPillLabel');
const toolPillTime = document.querySelector('#toolPillTime');
const toolPillBar = document.querySelector('#toolPillBar');
const toolToastEl = document.querySelector('#toolToast');

let toolHudState = null;
let toolHudTimer = null;
let toolToastTimer = null;
let lastToolKind = '';

function toolClock(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function renderToolHud() {
  const pill = toolHudState?.pill;
  if (!toolPillEl || !pill) {
    if (toolPillEl) toolPillEl.hidden = true;
    return;
  }

  const now = Date.now();
  let remain = 0;
  if (pill.paused) {
    remain = 0;
  } else if (pill.endsAt) {
    remain = pill.endsAt - now;
  }

  if (!pill.paused && pill.endsAt && remain < -4000) {
    toolPillEl.hidden = true;
    if (toolHudTimer) {
      clearInterval(toolHudTimer);
      toolHudTimer = null;
    }
    return;
  }

  toolPillEl.hidden = false;
  toolPillEl.dataset.tone = pill.kind || 'focus';
  if (toolPillLabel) toolPillLabel.textContent = pill.label || '';
  if (toolPillTime) {
    toolPillTime.textContent = pill.paused ? (pill.text || '已暂停') : toolClock(remain);
  }

  if (toolPillBar) {
    let pct = 0;
    if (pill.paused) {
      pct = 0;
    } else if (pill.durationMs > 0) {
      pct = Math.min(100, Math.max(0, ((pill.durationMs - remain) / pill.durationMs) * 100));
    }
    toolPillBar.style.width = `${pct.toFixed(1)}%`;
  }
}

function showToolToast(text, ms = 8000) {
  if (!toolToastEl || !text) return;
  toolToastEl.textContent = text;
  toolToastEl.hidden = false;
  clearTimeout(toolToastTimer);
  toolToastTimer = setTimeout(() => {
    if (toolToastEl) toolToastEl.hidden = true;
  }, Math.max(800, Math.min(ms, 12000)));
}

/* 生活动作：喝水、看远处、起身、下班这些一次性小动作。
   工具只发名字，宠物自己挑姿态和道具；一次只演一个，高优先级可以打断低优先级。 */
const TOOL_ACTION_DEFS = {
  // 动作都有对应立绘：端杯喝水 / 搭手远眺 / 拎包下班。
  // 手里已经拿着的（杯子、包）不再叠浮动小道具，免得一份动作两套图。
  drink: { pose: 'drink', act: '', prop: '', priority: 30, ms: 3200 },
  gaze: { pose: 'gaze', act: '', prop: 'window', priority: 50, ms: 3600 },
  stand: { pose: 'sheath', act: 'stretch', prop: '', priority: 40, ms: 2600 },
  leave: { pose: 'leave', act: '', prop: '', priority: 20, ms: 3200 },
  sleepy: { pose: 'doze', act: 'yawn', prop: 'lamp', priority: 10, ms: 3600 }
};

let lastToolActionAt = 0;
// demo 里点按钮时补一句提示语（真实提醒的文案由工具发过来）
const LIFE_ACTION_TEXT = { drink: '喝口水…', gaze: '望望远处…', leave: '收工啦', stand: '起来活动下', sleepy: '困了…' };
let toolActionBusy = false;
let toolActionPriority = 0;
let toolActionTimer = null;
let toolActionSerial = 0;
let pendingToolAction = null;

function toolActionDef(name) {
  return TOOL_ACTION_DEFS[name] || { pose: 'wave', act: 'glance', prop: '', priority: 10, ms: 2800 };
}

function startToolAction(action) {
  const def = toolActionDef(action.name);
  const ms = Math.max(1200, Math.min(6000, Number(action.ms) || def.ms));
  const serial = ++toolActionSerial;

  toolActionBusy = true;
  toolActionPriority = def.priority;
  // 睡着了也要被提醒叫醒：先退回待机，再演生活动作
  if (dozing) wake('tool');
  if (def.pose) {
    holdPose(def.pose, ms);
    applyPose();
  }
  if (def.act) playAct(def.act, ms);
  if (def.prop) root.dataset.lifeProp = def.prop;
  if (action.text) showToolToast(action.text, ms);

  clearTimeout(toolActionTimer);
  toolActionTimer = setTimeout(() => {
    if (serial !== toolActionSerial) return;
    toolActionBusy = false;
    toolActionPriority = 0;
    delete root.dataset.lifeProp;
    applyPose();
    if (pendingToolAction) {
      const next = pendingToolAction;
      pendingToolAction = null;
      startToolAction(next);
    }
  }, ms + 120);
}

function playToolAction(action) {
  if (!action?.name || document.hidden) return;
  const at = Number(action.at) || 0;
  if (at <= lastToolActionAt) return;
  lastToolActionAt = at;

  const def = toolActionDef(action.name);
  if (toolActionBusy) {
    if (def.priority >= toolActionPriority) pendingToolAction = action;
    return;
  }
  startToolAction(action);
}

window.setToolHud = (hud = {}) => {
  toolHudState = hud || {};

  if (hud?.toast?.text) {
    // 桥里可能留着几分钟前的 toast，过期就不放了
    const until = hud.toast.endsAt || (hud.toast.at || 0) + 8000;
    const left = until - Date.now();
    if (left > 0) showToolToast(hud.toast.text, left);
  }

  if (hud?.mood?.name) {
    const ms = Math.max(1000, (hud.mood.endsAt || 0) - Date.now());
    setMood(hud.mood.name, ms, true);
  }

  if (hud?.action) playToolAction(hud.action);

  const kind = hud?.pill?.kind || '';
  if (kind && kind !== lastToolKind) {
    if (kind === 'eye') setMood('sleepy', Math.max(2000, (hud.pill.endsAt || 0) - Date.now()), true);
    if (kind === 'stand') playAct('stretch', 1900);
  }
  lastToolKind = kind;

  renderToolHud();

  if (toolHudTimer) {
    clearInterval(toolHudTimer);
    toolHudTimer = null;
  }
  if (hud?.pill && !hud.pill.paused) {
    toolHudTimer = setInterval(renderToolHud, 500);
  }
};

/* 供悬浮窗 / demo 控制台调用 */
window.setPetState = setState;
window.setPetLook = setLook;
// 自测用：直接演一次生活动作（drink / gaze / leave），不用等提醒
window.petLife = (name) => {
  if (!TOOL_ACTION_DEFS[name]) return false;
  window.setToolHud({ action: { name, at: Date.now(), text: LIFE_ACTION_TEXT[name] || '' } });
  return true;
};
// 自测用：把姿态钉住 ms 毫秒（不改变真实状态），方便逐张验收立绘；传 'auto' 交还状态机
window.setPetPose = (pose, ms = 6000) => {
  if (pose === 'auto') {
    poseHold = null;
    applyPose();
    return root.dataset.pose;
  }
  holdPose(pose, ms);
  applyPose();
  return root.dataset.pose;
};
window.setPetSkin = (skin) => {
  if (skin) root.dataset.skin = skin;
};
window.setPetConfig = (config = {}) => {
  if (config.size) applySize(config.size);
  if (config.motion) applyMotion(config.motion);
  if (config.skin) root.dataset.skin = config.skin;
};
// 自测/演示：立刻来一次"停下来喘口气"，默认 4.2 秒
window.petFatigue = (ms = 4200, pose) => playFatigue(Number(ms) || 4200, true, pose);
window.setPetDozing = (on) => {
  if (on) {
    if (state === 'idle') doze();
  } else {
    wake('api');
  }
};
window.getPetPats = () => pats;
window.getPetActivity = () => activity;
window.setPetFx = (mode) => fx.setMode(mode);
window.setPetMood = (name, ms = 0) => setMood(name, ms, true);
window.setPetProgress = (value) => setProgress(value);
window.setPetProp = (kind) => setProp(kind, false);
window.patPet = (zone = 'face') => pat(zone);
window.setPetTime = (hour) => startTime(Number(hour));
window.setPetPats = (value) => {
  pats = Math.max(0, Number(value) || 0);
  applyBond();
};
// 配饰显隐：'flower' / 'crown' 戴上或摘下（on 传 false），'none' 全部摘下
window.setPetAccessory = (name, on = true) => {
  const map = { flower: 'has-flower', crown: 'has-crown' };
  if (name === 'none') {
    accWorn = {};
  } else if (map[name]) {
    if (on) accWorn[map[name]] = 1;
    else delete accWorn[map[name]];
  }
  applyBond();
  return Object.keys(accWorn);
};

/* demo 控制台：用 postMessage，跨域 iframe（含 file://）也能驱动 */
window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'aipets-demo') return;

  if (data.state || typeof data.activity === 'string') {
    holdState = true;
    setState(data.state || state, { activity: typeof data.activity === 'string' ? data.activity : '' });
  }

  if (data.size || data.motion) {
    window.setPetConfig({ size: data.size, motion: data.motion });
  }

  if (typeof data.doze === 'boolean') {
    window.setPetDozing(data.doze);
  }

  if (data.skin) {
    root.dataset.skin = data.skin;
  }

  if (data.prop) {
    setProp(data.prop, true);
  }

  if (data.progress !== undefined) {
    if (data.progress === 'indeterminate') {
      root.dataset.prog = 'indeterminate';
    } else if (data.progress === null) {
      delete root.dataset.prog;
    } else {
      root.style.setProperty('--prog', String(data.progress));
      root.dataset.prog = 'on';
    }
  }

  if (data.blink) {
    blinkOnce();
  }

  // 工作喘息：demo 里点一下就能看，不必等两分钟
  if (data.fatigue) {
    playFatigue(Number(data.fatigueMs) || 4200, true, data.fatiguePose);
  }

  // 生活动作：demo 里点一下直接演喝水 / 远眺 / 收工
  if (data.life) {
    window.petLife(data.life);
  }

  if (data.pat) {
    pat(data.patZone || 'face');
  }

  if (data.mood) {
    window.setPetMood(data.mood, data.moodMs || (data.mood === 'neutral' ? 0 : 8000));
  }

  // 配饰：'' / 'none' 全摘，'flower' / 'crown' 戴上
  if (data.acc !== undefined) {
    window.setPetAccessory(data.acc === '' ? 'none' : data.acc, data.accOn !== false);
  }

  if (data.time) {
    window.setPetTime(data.time);
  }

  if (data.dwell) {
    dwellLocked = true;
    root.dataset.dwell = String(data.dwell);
  }

  if (data.combo) {
    root.dataset.combo = String(data.combo);
    if (Number(data.combo) >= 3 && data.state === 'success') {
      fx.setMode('confetti');
    }
  }

  // 姿态钉住：demo 页里逐个看剑客的 13 张立绘，不用等真实时机
  if (data.pose) {
    if (data.pose === 'auto') {
      poseHold = null;
      applyPose();
    } else {
      holdState = true;
      window.setPetPose(data.pose, data.poseMs || 60000);
    }
  }
});

load();
