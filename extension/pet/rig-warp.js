/* ============================================================
   墨蓝剑客 · 网格形变（warp rig）
   ------------------------------------------------------------
   立绘仍然是原画像素（不重画、不抠件），但每帧在 GPU 上对它做一次
   连续形变，把"整张贴纸缩放"换成真正的身体动作：

     · 呼吸   —— 胸腹区域纵向起伏，权重限定在 0.42~0.72 高度
     · 重心   —— 全身以脚底为支点左右摆，越往上位移越大
     · 点头   —— 头部区域独立的纵向迟滞
     · 发丝   —— 头顶/马尾额外横摆，相位比身体晚 0.85 秒
     · 微倾   —— 绕颈部支点做极小的旋转，模拟上半身放松

   形变场全部用 smoothstep 加权，位移在相邻区域连续过渡，
   所以不会有裁切缝、也不会有两层重影。脚底权重为 0，永远踩在原地。
   ============================================================ */

(function () {
  const POSES = ['idle', 'think', 'run', 'win', 'sad', 'doze', 'wave'];

  // 每个姿态一套形变参数：amp 位移幅度 / speed 频率 / breath 呼吸权重
  const PARAM = {
    idle: { amp: 1.0, speed: 1.0, breath: 1.0 },
    think: { amp: 0.85, speed: 0.9, breath: 0.95 },
    run: { amp: 2.6, speed: 3.0, breath: 1.6 },
    win: { amp: 2.2, speed: 2.0, breath: 1.8 },
    sad: { amp: 0.55, speed: 0.7, breath: 0.7 },
    doze: { amp: 0.75, speed: 0.55, breath: 1.4 },
    wave: { amp: 1.3, speed: 1.2, breath: 1.0 }
  };

  // 动效强度（安静也要看得出来，否则整张图不动）
  const MOTION = { quiet: 0.9, normal: 1.2, lively: 1.7 };

  const W = 900;
  const H = 1340;
  const CX = 0.418;   // 人物中轴（画布宽度比例）
  const NECK = 0.80;  // 颈支点
  const WAIST = 0.52; // 腰支点

  const VS = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  const FS = `
    precision mediump float;
    varying vec2 vUv;
    uniform sampler2D uTexA;
    uniform sampler2D uTexB;
    uniform float uMix;
    uniform float uT;      // 已经按状态频率缩放过的秒数
    uniform float uAmp;
    uniform float uBreath;
    uniform float uCx;
    uniform float uWaist;
    uniform float uNeck;

    void main() {
      vec2 uv = vUv;
      float h = clamp(uv.y, 0.0, 1.0);          // 0 = 脚底，1 = 头顶

      // ---- 1. 腰部支点：上半身像活人一样前后微倾，腿脚完全不动 ----
      float wb = smoothstep(0.44, 0.96, h);
      float bend = sin(uT * 0.86) * 0.048 * uAmp * wb;
      vec2 q = uv - vec2(uCx, uWaist);
      float sb = sin(bend);
      float cb = cos(bend);
      uv = vec2(uCx, uWaist) + vec2(q.x * cb - q.y * sb, q.x * sb + q.y * cb);

      // ---- 2. 颈支点：头部再多偏一点，落在腰部动作之后，形成跟随 ----
      float wn = smoothstep(0.74, 1.0, h);
      float nod = sin(uT * 0.86 - 0.55) * 0.052 * uAmp * wn;
      vec2 r = uv - vec2(uCx, uNeck);
      float sn = sin(nod);
      float cn = cos(nod);
      uv = vec2(uCx, uNeck) + vec2(r.x * cn - r.y * sn, r.x * sn + r.y * cn);

      // ---- 3. 发丝：相位最晚，幅度最大，只有头顶/马尾这一段 ----
      float wh = smoothstep(0.66, 1.0, h);
      uv.x += sin(uT * 1.05 - 1.15) * 0.024 * uAmp * wh;

      // ---- 4. 呼吸：胸腹容积变化，纵向起伏 ----
      float belly = smoothstep(0.38, 0.62, h) * (1.0 - smoothstep(0.68, 0.88, h));
      uv.y += sin(uT * 1.35) * 0.010 * uBreath * belly;

      // ---- 5. 头部起伏：呼吸带起来的点头，比身体晚一拍 ----
      uv.y += sin(uT * 1.35 - 0.8) * 0.006 * uBreath * smoothstep(0.78, 1.0, h);

      vec4 a = texture2D(uTexA, uv);
      vec4 b = texture2D(uTexB, uv);
      gl_FragColor = mix(a, b, uMix);
    }
  `;

  const canvas = document.querySelector('.rig-knight .ka-canvas');
  const stage = document.querySelector('.rig-knight .ka-stage');
  const halo = document.querySelector('.rig-knight .k-halo');
  if (!canvas || !stage) return;

  const imgs = {};
  stage.querySelectorAll('.ka-pose').forEach((el) => {
    imgs[el.dataset.pose] = el;
  });

  let gl = null;
  let gl2 = false;
  let prog = null;
  let uni = {};
  let quad = null;
  const tex = {};       // pose -> WebGLTexture
  const texUsed = {};   // pose -> 最后使用序号（显存 LRU 用）
  let useSeq = 0;
  const MAX_TEX = 2;    // 当前姿态 + 上一姿态，其余删掉重传，省显存
  let curPose = 'idle';
  let prevPose = 'idle';
  let fadeStart = 0;
  let amp = 1;
  let speed = 1;
  let breath = 1;
  let motion = MOTION.quiet;
  let t0 = 0;
  let running = false;

  function compile(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function setupGL() {
    const opts = {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false
    };
    // 先要 WebGL2：立绘是 900×1340（非 2 次幂），只有 WebGL2 能给它生成 mipmap。
    // 缩到 100% 尺寸时是 8 倍缩小，没有 mipmap 的线性过滤会让轮廓和刀身纹样抖。
    gl = canvas.getContext('webgl2', opts);
    gl2 = !!gl;
    if (!gl) gl = canvas.getContext('webgl', opts);
    if (!gl) return false;

    const vs = compile(gl.VERTEX_SHADER, VS);
    const fs = compile(gl.FRAGMENT_SHADER, FS);
    if (!vs || !fs) return false;

    prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
    gl.useProgram(prog);

    quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    uni = {
      texA: gl.getUniformLocation(prog, 'uTexA'),
      texB: gl.getUniformLocation(prog, 'uTexB'),
      mix: gl.getUniformLocation(prog, 'uMix'),
      t: gl.getUniformLocation(prog, 'uT'),
      amp: gl.getUniformLocation(prog, 'uAmp'),
      breath: gl.getUniformLocation(prog, 'uBreath'),
      cx: gl.getUniformLocation(prog, 'uCx'),
      waist: gl.getUniformLocation(prog, 'uWaist'),
      neck: gl.getUniformLocation(prog, 'uNeck')
    };
    gl.uniform1f(uni.cx, CX);
    gl.uniform1f(uni.waist, WAIST);
    gl.uniform1f(uni.neck, NECK);

    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    canvas.width = W;
    canvas.height = H;
    return true;
  }

  function uploadPose(pose) {
    const img = imgs[pose];
    if (!img || !img.complete || !img.naturalWidth) return null;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); // 让 v=0 对应脚底
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (gl2) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    tex[pose] = t;
    texUsed[pose] = ++useSeq;
    return t;
  }

  // 七张立绘全留着要 7×900×1340×4B ≈ 34MB 显存。桌面常驻小程序不该这么吃，
  // 所以只留最近用过的两张，其余删纹理由 ensureTexture 重传。
  function pruneTextures() {
    const alive = Object.keys(tex);
    if (alive.length <= MAX_TEX) return;
    alive.sort((a, b) => (texUsed[b] || 0) - (texUsed[a] || 0));
    alive.slice(MAX_TEX).forEach((pose) => {
      if (pose === curPose || pose === prevPose) return;
      gl.deleteTexture(tex[pose]);
      delete tex[pose];
      delete texUsed[pose];
    });
  }

  function ensureTexture(pose) {
    if (tex[pose]) {
      texUsed[pose] = ++useSeq;
      return tex[pose];
    }
    const img = imgs[pose];
    if (!img) return null;
    if (img.complete && img.naturalWidth) return uploadPose(pose);
    img.addEventListener('load', () => {
      if (!tex[pose] && gl) {
        uploadPose(pose);
        if (pose === curPose) document.body.dataset.warp = 'on';
        updateHaloPlacement(pose);
      }
    }, { once: true });
    return null;
  }

  function frame(now) {
    if (!running) return;
    requestAnimationFrame(frame);
    if (document.hidden) return;
    if (!canvas.offsetParent) return; // 皮肤不是剑客时页面被隐藏，别空转

    const texA = ensureTexture(prevPose) || tex[curPose];
    const texB = ensureTexture(curPose);
    if (!texA || !texB) return;

    const mix = fadeStart ? Math.min(1, (now - fadeStart) / 260) : 1;
    if (mix >= 1) fadeStart = 0;

    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texA);
    gl.uniform1i(uni.texA, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texB);
    gl.uniform1i(uni.texB, 1);
    gl.uniform1f(uni.mix, mix);
    gl.uniform1f(uni.t, ((now - t0) / 1000) * speed);
    gl.uniform1f(uni.amp, amp * motion);
    gl.uniform1f(uni.breath, breath * motion);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    pruneTextures();
    if (document.body.dataset.warp !== 'on') document.body.dataset.warp = 'on';

    // 光环是 CSS 画的、不在这张位图里，得跟着头一起走，否则头一动就脱开
    if (halo) {
      const tt = ((now - t0) / 1000) * speed;
      const a = amp * motion;
      const b = breath * motion;
      const bend = Math.sin(tt * 0.86) * 0.048 * a;
      const nod = Math.sin(tt * 0.86 - 0.55) * 0.052 * a;
      const dx = (bend * 0.30 + nod * 0.15) * 0.672;
      const dy = Math.sin(tt * 1.35) * 0.010 * b * 0.55 + Math.sin(tt * 1.35 - 0.8) * 0.006 * b;
      const petH = canvas.clientHeight || 400;
      halo.style.translate = `${(dx * petH).toFixed(2)}px ${(dy * petH).toFixed(2)}px`;
    }
  }

  function updateHaloPlacement(pose) {
    if (!halo) return;
    const t = measureHead(pose);
    if (t == null) return;
    // 环高 4.4%，再留 0.8% 的缝，所以顶端 = 发顶 - 5.2%
    halo.style.top = `${(t * 100 - 5.2).toFixed(2)}%`;
  }

  // 七个姿态的头顶高度不一样（举手、低头），光环得按当前姿态重新落在头顶
  const headTop = {};

  function measureHead(pose) {
    if (headTop[pose] !== undefined) return headTop[pose];
    const img = imgs[pose];
    if (!img || !img.complete || !img.naturalWidth) return null;
    const s = 0.25;
    const w = Math.round(W * s);
    const h = Math.round(H * s);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, w, h);
    const data = g.getImageData(0, 0, w, h).data;
    const x0 = Math.round(w * 0.28);
    const x1 = Math.round(w * 0.70);
    let top = -1;
    for (let y = 0; y < h && top < 0; y++) {
      for (let x = x0; x < x1; x++) {
        if (data[(y * w + x) * 4 + 3] > 40) {
          top = y;
          break;
        }
      }
    }
    headTop[pose] = top < 0 ? null : top / h;
    return headTop[pose];
  }

  function start() {
    if (running) return;
    running = true;
    t0 = performance.now();
    requestAnimationFrame(frame);
  }

  function setPose(pose) {
    if (!POSES.includes(pose)) pose = 'idle';
    const p = PARAM[pose] || PARAM.idle;
    amp = p.amp;
    speed = p.speed;
    breath = p.breath;

    if (!gl && !setupGL()) return;         // 没 WebGL 就继续用静态贴图
    ensureTexture('idle');
    updateHaloPlacement(pose);
    if (pose === curPose) {
      start();
      return;
    }
    prevPose = curPose;
    curPose = pose;
    ensureTexture(pose);
    // 先把旧姿态也补上，避免首帧只有半边
    if (!tex[prevPose]) prevPose = pose;
    fadeStart = performance.now();
    start();
  }

  function setMotion(mode) {
    motion = MOTION[mode] || MOTION.quiet;
  }

  window.KnightWarp = {
    setPose,
    setMotion,
    debug: () => headTop,
    info: () => ({ gl2, alive: Object.keys(tex) })
  };

  // 贴图加载完后把静态 <img> 藏掉，露出 canvas
  const first = imgs.idle;
  if (first) {
    if (first.complete && first.naturalWidth) setPose(curPose);
    else first.addEventListener('load', () => setPose(curPose), { once: true });
  }
})();