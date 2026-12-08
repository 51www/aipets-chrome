const sign = document.querySelector('#sign');
const connectionText = document.querySelector('#connectionText');
const closeButton = document.querySelector('#closePet');
const canvas = document.querySelector('#fx');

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

/* 来源标签：等待 / 成功 / 失败时显示 3~5 个字，标出是哪个智能体在调用 */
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

  document.body.dataset.state = state;
  if (sign) sign.textContent = STATE_COPY[state].sign;
  setCaption(state);
  setSourceTag(state, typeof options?.label === 'string' ? options.label : '');

  fx.setMode(state === 'success' ? 'fireworks' : state === 'running' ? 'dust' : null);

  if (state === 'success' && !holdState) {
    successTimer = setTimeout(() => setState('idle'), 10000);
  }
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

async function load() {
  const params = new URLSearchParams(location.search);
  if (params.get('float') === '1') {
    document.body.dataset.float = '1';
  }

  const previewState = params.get('state');
  if (previewState) {
    holdState = true;
    setState(previewState);
    if (connectionText) connectionText.textContent = '预览';
    return;
  }

  const [stateResponse, statusResponse] = await Promise.all([
    send({ type: 'GET_STATE' }),
    send({ type: 'GET_PET_STATE' })
  ]);

  if (stateResponse?.ok) {
    document.body.dataset.skin = stateResponse.config?.petSkin || 'default';
  }

  if (statusResponse?.ok) {
    setState(statusResponse.state, { label: statusResponse.label });
    if (connectionText) connectionText.textContent = statusResponse.connected ? '已连接' : '未连接';
  }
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

    if (message?.type === 'CONNECTION_CHANGED' && connectionText) {
      connectionText.textContent = message.connected ? '已连接' : '未连接';
    }
  });
}

/* macOS WKWebView 壳没有 app-region，改由脚本把拖拽位移转发给原生窗口 */
const nativeShell = window.webkit?.messageHandlers?.pet;
if (nativeShell) {
  const petElement = document.querySelector('#pet');
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  petElement?.addEventListener('mousedown', (event) => {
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

window.setPetState = setState;

load();