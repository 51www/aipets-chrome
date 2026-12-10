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

function setCaption(state) {
  if (captionTimer) {
    clearInterval(captionTimer);
    captionTimer = null;
  }

  const lines = CAPTION_LINES[state];
  if (!captionEl || !captionText || !lines) {
    captionEl?.classList.remove('show');
    return;
  }

  captionIndex = 0;
  captionText.classList.remove('swap');
  captionText.textContent = lines[0];
  captionEl.classList.add('show');

  captionTimer = setInterval(() => {
    if (!captionText) return;
    captionIndex = (captionIndex + 1) % lines.length;
    captionText.classList.add('swap');
    setTimeout(() => {
      captionText.textContent = lines[captionIndex];
      captionText.classList.remove('swap');
    }, 180);
  }, 3600);
}

const chromeApi = typeof chrome !== 'undefined' && chrome?.runtime?.id ? chrome : null;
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
  blinkTimer = setTimeout(() => {
    blinkOnce();
    scheduleBlink();
  }, min + Math.random() * (max - min));
}

function blinkOnce() {
  if (dozing || document.hidden) return;
  if (!['idle', 'running', 'waiting'].includes(state)) return;
  root.classList.add('is-blinking');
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
let pats = 0;
try {
  pats = Number(localStorage.getItem(PAT_KEY)) || 0;
} catch {
  pats = 0;
}
let lastPatAt = 0;
let patTimer = null;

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
  try {
    localStorage.setItem(PAT_KEY, String(pats));
  } catch {
  }
}

function pat() {
  const now = Date.now();
  if (now - lastPatAt < 320) return;
  lastPatAt = now;
  pats += 1;
  applyBond();

  if (dozing) wake('click');

  if (['idle', 'waiting', 'success', 'error'].includes(state)) {
    root.classList.remove('is-patted');
    void root.offsetWidth;
    root.classList.add('is-patted');
    clearTimeout(patTimer);
    patTimer = setTimeout(() => root.classList.remove('is-patted'), 1150);
  }

  window.parent?.postMessage?.({ type: 'aipets-pet', pats, bond: bondLevel() }, '*');
}

/* ---------- 打瞌睡 / 惊醒 ---------- */

let dozing = false;
let idleSince = Date.now();
let dozeTimer = null;

function checkDoze() {
  clearInterval(dozeTimer);
  dozeTimer = setInterval(() => {
    if (dozing || state !== 'idle' || document.hidden) return;
    if (Date.now() - idleSince < MOTION[petMotion].doze) return;
    doze();
  }, 3000);
}

function doze() {
  if (dozing) return;
  dozing = true;
  if (root.dataset.act) delete root.dataset.act;
  root.dataset.dozing = '1';
  if (sign) sign.textContent = '睡着了';
}

function wake(reason = 'state') {
  if (!dozing) return;
  dozing = false;
  delete root.dataset.dozing;
  idleSince = Date.now();
  if (sign) sign.textContent = STATE_COPY[state]?.sign || '待机中';
  if (reason === 'move' || reason === 'click') playAct('wake', 820);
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

function setState(next, options = {}) {
  state = STATE_COPY[next] ? next : 'idle';
  if (successTimer) {
    clearTimeout(successTimer);
    successTimer = null;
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
  if (sign) {
    sign.textContent = state === 'success' && combo >= 2 ? `连击 ×${combo}` : STATE_COPY[state].sign;
  }
  setCaption(state);
  setSourceTag(state, typeof options?.label === 'string' ? options.label : '');

  fx.setMode(
    state === 'success'
      ? combo >= 3
        ? 'confetti'
        : 'fireworks'
      : state === 'running'
        ? 'dust'
        : null
  );

  onStateChange();

  if (state === 'success' && !holdState) {
    successTimer = setTimeout(() => setState('idle'), 10000);
  }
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
  stateSince = Date.now();
  tickDwell();
  clearInterval(dwellTimer);
  dwellTimer = setInterval(tickDwell, 1000);

  document.querySelector('#patZone')?.addEventListener('click', () => pat());

  if (reduceMotion) {
    root.dataset.motion = 'quiet';
    return;
  }
  idleSince = Date.now();
  scheduleBlink();
  scheduleAct();
  checkDoze();

  document.addEventListener('mousemove', (event) => {
    setLook(event.clientX, event.clientY);
  }, { passive: true });

  petEl?.addEventListener('pointerdown', () => wake('click'));

  window.aipetsOverlay?.onCursor?.((point) => {
    setLook(Number(point?.x), Number(point?.y));
  });
}

async function load() {
  const params = new URLSearchParams(location.search);
  if (params.get('float') === '1') {
    root.dataset.float = '1';
  }

  const previewState = params.get('state');

  if (chromeApi) {
    const [stateResponse, statusResponse] = await Promise.all([
      send({ type: 'GET_STATE' }),
      send({ type: 'GET_PET_STATE' })
    ]);

    if (stateResponse?.ok) {
      applyConfig(stateResponse.config);
    }

    if (statusResponse?.ok) {
      setState(statusResponse.state, { label: statusResponse.label });
      if (connectionText) connectionText.textContent = statusResponse.connected ? '已连接' : '未连接';
    }
  }

  if (params.get('size')) applySize(params.get('size'));
  if (params.get('motion')) applyMotion(params.get('motion'));

  if (previewState) {
    holdState = true;
    setState(previewState);
    if (connectionText) connectionText.textContent = '预览';
  }

  startBehaviors();
}

closeButton?.addEventListener('click', async () => {
  await send({ type: 'CLOSE_PET' });
  window.close();
});

if (chromeApi) {
  chromeApi.runtime.onMessage.addListener((message) => {
    if (message?.type === 'PET_STATE') {
      setState(message.state, { label: message.label });
    }

    if (message?.type === 'STATE_UPDATED' && message.task?.state) {
      setState(message.task.state, { label: message.task.label });
    }

    if (message?.type === 'CONFIG_UPDATED' && message.config) {
      applyConfig(message.config);
    }

    if (message?.type === 'CONNECTION_CHANGED' && connectionText) {
      connectionText.textContent = message.connected ? '已连接' : '未连接';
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

/* 供悬浮窗 / demo 控制台调用 */
window.setPetState = setState;
window.setPetLook = setLook;
window.setPetConfig = (config = {}) => {
  if (config.size) applySize(config.size);
  if (config.motion) applyMotion(config.motion);
};
window.setPetDozing = (on) => {
  if (on) {
    if (state === 'idle') doze();
  } else {
    wake('api');
  }
};
window.getPetPats = () => pats;
window.setPetFx = (mode) => fx.setMode(mode);

/* demo 控制台：用 postMessage，跨域 iframe（含 file://）也能驱动 */
window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'aipets-demo') return;

  if (data.state) {
    holdState = true;
    setState(data.state);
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

  if (data.blink) {
    blinkOnce();
  }

  if (data.pat) {
    pat();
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
});

load();
