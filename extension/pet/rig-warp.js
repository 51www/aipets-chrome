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
  const POSES = ['idle', 'think', 'run', 'run-b', 'run-f', 'win', 'sad', 'doze', 'wave', 'draw', 'sheath', 'stretch', 'sit', 'crouch', 'lookback'];

  // 每个姿态一套形变参数：amp 位移幅度 / speed 频率 / breath 呼吸权重
  // head：头部额外衰减（1 = 全幅）。侧身/前冲的姿态头本来就不在中轴上，
  // 绕腰支点一转整颗头会横着滑，所以要压低。
  const PARAM = {
    idle: { amp: 1.0, speed: 1.0, breath: 1.0 },
    think: { amp: 0.85, speed: 0.9, breath: 0.95 },
    // 工作（前冲跑）：头偏在中轴左边，幅度一大就成纸片，只留身体重心和发丝
    run: { amp: 1.15, speed: 2.2, breath: 1.05, head: 0.5 },
    // 跑循环的另外两帧：只换腿，躯干参数与 run 完全一致，否则切帧会抖
    'run-b': { amp: 1.15, speed: 2.2, breath: 1.05, head: 0.5 },
    'run-f': { amp: 1.15, speed: 2.2, breath: 1.05, head: 0.5 },
    win: { amp: 1.8, speed: 2.0, breath: 1.6, head: 0.75 },
    sad: { amp: 0.55, speed: 0.7, breath: 0.7 },
    doze: { amp: 0.75, speed: 0.55, breath: 1.4 },
    wave: { amp: 1.3, speed: 1.2, breath: 1.0 },
    // 拔刀：动作快、幅度中，像一次短促的蓄力
    draw: { amp: 1.7, speed: 2.1, breath: 1.2 },
    // 守候：比待机更静，只有呼吸
    sheath: { amp: 0.62, speed: 0.75, breath: 0.9 },
    // 伸懒腰：慢而大，胸腔起伏明显
    stretch: { amp: 1.9, speed: 0.68, breath: 1.7 },
    // 席地而坐：动作收得很小，只有呼吸和一点点歪头
    sit: { amp: 0.7, speed: 0.6, breath: 1.35 },
    // 蹲着缓一缓：整个人缩成一团，呼吸浅、几乎不动，只有极小的起伏
    crouch: { amp: 0.42, speed: 0.5, breath: 0.75 },
    // 回头看一眼：头已经转过去了，身体别跟着晃，几乎只剩呼吸
    lookback: { amp: 0.5, speed: 0.85, breath: 0.9 }
  };

  // 动效强度（安静也要看得出来，否则整张图不动）
  const MOTION = { quiet: 0.9, normal: 1.2, lively: 1.7 };

  const W = 900;
  const H = 1340;
  const CX = 0.418;   // 人物中轴（画布宽度比例）
  const NECK = 0.80;  // 颈支点
  const WAIST = 0.52; // 腰支点

  // 眼睛位置（量自 hero-idle：左右眼中心 x≈360 / 417，距发顶 130px）
  // x1/x2 是画布宽度比例，top 是发顶往下的距离比例，rx/ry 是眼窝椭圆半径
  const EYE = { x1: 0.400, x2: 0.463, top: 0.097, rx: 0.018, ry: 0.011 };

  // 坐姿整个人矮了一截、头也垂着，眼睛位置完全不能用站姿那套，单独覆盖
  const EYE_POSE = {
    sit: { x1: 0.402, x2: 0.462, top: 0.109, rx: 0.019, ry: 0.0115 },
    // 蹲姿低头看斜下方，眼睛整体更低更靠中间，且被额发压掉一部分
    crouch: { x1: 0.388, x2: 0.434, top: 0.116, rx: 0.017, ry: 0.010 },
    // 回头：四分之三侧脸，两只眼挤到脸的一侧，眼窝更窄
    lookback: { x1: 0.487, x2: 0.519, top: 0.078, rx: 0.013, ry: 0.0085 }
  };
  const BLINK_MS = 190;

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
    uniform float uHead;   // 头部衰减（侧身姿态压低，避免整颗头被拉成纸片）
    uniform float uCx;
    uniform float uWaist;
    uniform float uNeck;
    uniform vec3 uEv;      // 偶发小事件：x 额外倾身 / y 额外点头 / z 额外交丝
    uniform float uBlink;  // 0 = 睁眼，1 = 闭眼
    uniform vec3 uEye;     // x 左眼中心 / y 右眼中心 / z 眼睛所在的 v
    uniform vec2 uEyeR;    // 眼窝椭圆半径

    // 眼睛那一小块：把纹理纵向压向中轴，眼睑就当从上面盖下来了
    float eyeMask(vec2 uv, float cx) {
      vec2 d = vec2((uv.x - cx) / uEyeR.x, (uv.y - uEye.z) / uEyeR.y);
      return 1.0 - smoothstep(0.72, 1.0, length(d));
    }

    void main() {
      vec2 uv = vUv;
      float h = clamp(uv.y, 0.0, 1.0);          // 0 = 脚底，1 = 头顶

      // ---- 1. 腰部支点：上半身像活人一样前后微倾，腿脚完全不动 ----
      // 权重在颈部就吃满，头颈以上跟着上半身整体刚性转动，不再被拉出剪切
      float wb = smoothstep(0.44, 0.80, h);
      float bend = sin(uT * 0.86) * 0.048 * uAmp * wb + uEv.x * wb;
      vec2 q = uv - vec2(uCx, uWaist);
      float sb = sin(bend);
      float cb = cos(bend);
      uv = vec2(uCx, uWaist) + vec2(q.x * cb - q.y * sb, q.x * sb + q.y * cb);

      // ---- 2. 颈支点：头部再多偏一点，落在腰部动作之后，形成跟随 ----
      // 过渡带压到 0.74~0.84（原来是到 1.0），头本身作为一个整体转，内部不产生形变
      float wn = smoothstep(0.74, 0.84, h) * uHead;
      float ph = uT * 0.86 - 0.55;
      float nod = sin(ph) * 0.062 * uAmp * wn + uEv.y * wn;
      vec2 r = uv - vec2(uCx, uNeck);
      float sn = sin(nod);
      float cn = cos(nod);
      uv = vec2(uCx, uNeck) + vec2(r.x * cn - r.y * sn, r.x * sn + r.y * cn);
      // 歪头之外再来一点真·点头：整颗头沿颈轴微沉，跟歪头错开四分之一拍
      uv.y += sin(ph + 1.55) * 0.009 * uAmp * wn + uEv.y * 0.35 * wn;

      // ---- 3. 发丝：相位最晚，幅度最大，只有头顶/马尾这一段 ----
      // 同样收窄过渡带：发丝整束甩，而不是每一缕被拉长
      float wh = smoothstep(0.64, 0.78, h) * uHead;
      uv.x += sin(uT * 1.05 - 1.15) * 0.024 * uAmp * wh + uEv.z * wh;

      // ---- 4. 呼吸：胸腹容积变化，纵向起伏 ----
      float belly = smoothstep(0.38, 0.62, h) * (1.0 - smoothstep(0.68, 0.88, h));
      uv.y += sin(uT * 1.35) * 0.010 * uBreath * belly;

      // ---- 5. 头部起伏：呼吸带起来的点头，比身体晚一拍 ----
      uv.y += sin(uT * 1.35 - 0.8) * 0.006 * uBreath * smoothstep(0.78, 0.86, h) * uHead;

      // ---- 6. 眨眼放到取色之后做（见下方 uBlink 处理）----

      vec4 a = texture2D(uTexA, uv);
      vec4 b = texture2D(uTexB, uv);
      vec4 col = mix(a, b, uMix);

      /* 闭合眼皮：不靠压扁纹理（会把眉毛和刘海一起吸下来），
         而是用眼睛正下方那块皮肤盖住眼睛，再压一条眼睑线。 */
      if (uBlink > 0.002) {
        float m = max(eyeMask(uv, uEye.x), eyeMask(uv, uEye.y)) * uBlink;
        vec3 lid = texture2D(uTexB, vec2(uv.x, uEye.z - uEyeR.y * 2.2)).rgb;
        col.rgb = mix(col.rgb, lid, m);
        float band = exp(-pow((uv.y - (uEye.z - uEyeR.y * 0.3)) / (uEyeR.y * 0.3), 2.0));
        col.rgb *= 1.0 - 0.38 * m * band;
      }
      gl_FragColor = col;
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
  const MAX_TEX = 4;    // 当前姿态 + 上一姿态 + 跑循环的三帧，其余删掉重传，省显存
  let curPose = 'idle';
  let prevPose = 'idle';
  let fadeStart = 0;
  let amp = 1;
  let speed = 1;
  let breath = 1;
  let head = 1;      // 头部衰减：侧身姿态压低，避免绕腰支点转时头被拉成纸片
  let motion = MOTION.quiet;
  let t0 = 0;
  let running = false;

  /* ---------- 跑循环 ----------
     工作状态不是一张定格图：三帧按 8fps 硬切，围着重心上下起伏。
     帧名顺序 = 后腿蹬直 → 收腿 → 抬膝，转一圈 500ms，接近真人跑步节奏。
     三帧都用同一套形变参数、对齐过头部与躯干，所以切帧不抖。 */
  const RUN_CYCLE = ['run-f', 'run', 'run-b', 'run'];
  const RUN_STEP = 125;
  let runActive = false;
  let runIdx = 1;
  let runNextAt = 0;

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
      head: gl.getUniformLocation(prog, 'uHead'),
      cx: gl.getUniformLocation(prog, 'uCx'),
      waist: gl.getUniformLocation(prog, 'uWaist'),
      neck: gl.getUniformLocation(prog, 'uNeck'),
      ev: gl.getUniformLocation(prog, 'uEv'),
      blink: gl.getUniformLocation(prog, 'uBlink'),
      eye: gl.getUniformLocation(prog, 'uEye'),
      eyeR: gl.getUniformLocation(prog, 'uEyeR')
    };
    gl.uniform2f(uni.eyeR, EYE.rx, EYE.ry);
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
        updatePropAnchor(pose);
      }
    }, { once: true });
    return null;
  }

  function frame(now) {
    if (!running) return;
    requestAnimationFrame(frame);
    if (document.hidden) return;
    if (!canvas.offsetParent) return; // 皮肤不是剑客时页面被隐藏，别空转

    // 跑循环：只换帧，不做淡入淡出（淡化会让腿看起来在糊）
    if (runActive && now >= runNextAt) {
      runIdx = (runIdx + 1) % RUN_CYCLE.length;
      const next = RUN_CYCLE[runIdx];
      if (next !== curPose) {
        const np = PARAM[next] || PARAM.run;
        prevPose = curPose;
        curPose = next;
        amp = np.amp;
        speed = np.speed;
        breath = np.breath;
        head = np.head == null ? 1 : np.head;
        fadeStart = 0;
      }
      runNextAt = now + RUN_STEP;
    }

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
    gl.uniform1f(uni.head, head);
    updateEvent(now);
    gl.uniform3f(uni.ev, evNow[0] * amp * motion, evNow[1] * amp * motion, evNow[2] * amp * motion);
    updateBlink(now);
    gl.uniform1f(uni.blink, blinkVal);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    pruneTextures();
    if (document.body.dataset.warp !== 'on') document.body.dataset.warp = 'on';

    // 光环是 CSS 画的、不在这张位图里，得跟着头一起走，否则头一动就脱开
    if (halo) {
      const tt = ((now - t0) / 1000) * speed;
      const a = amp * motion;
      const b = breath * motion;
      const bend = Math.sin(tt * 0.86) * 0.048 * a;
      const nod = Math.sin(tt * 0.86 - 0.55) * 0.062 * a * head;
      const ex = evNow[0] * a;
      const ey = evNow[1] * a * head;
      const dx = (bend * 0.30 + nod * 0.15 + ex * 0.30 + ey * 0.15) * 0.672;
      const dy = Math.sin(tt * 1.35) * 0.010 * b * 0.55 + Math.sin(tt * 1.35 - 0.8) * 0.006 * b * head
        + Math.sin(tt * 0.86 - 0.55 + 1.55) * 0.009 * a * 0.9 * head + ey * 0.55;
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
    if (gl) updateEye(t, pose);
  }

  // 眼睛在 uv 里的高度随姿态变（低头/歪头/坐在地上），得跟着发顶一起挪
  function updateEye(top, pose) {
    const e = EYE_POSE[pose] || EYE;
    gl.uniform3f(uni.eye, e.x1, e.x2, 1 - (top + e.top));
    gl.uniform2f(uni.eyeR, e.rx, e.ry);
  }

  // 七个姿态的头顶高度不一样（举手、低头），光环得按当前姿态重新落在头顶
  const headTop = {};

  function measureHead(pose) {
    // 跑循环的三帧是对齐过的，头顶同一个位置，量一次就够（省掉两次整图采样）
    if (pose === 'run-b' || pose === 'run-f') return measureHead('run');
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
    head = p.head == null ? 1 : p.head;

    if (!gl && !setupGL()) return;         // 没 WebGL 就继续用静态贴图
    ensureTexture('idle');
    updateHaloPlacement(pose);

    // 工作状态进跑循环；已经在循环里就别重置相位，否则每次状态刷新都会顿一下
    if (pose === 'run') {
      if (runActive) {
        start();
        return;
      }
      runActive = true;
      runIdx = 1;
      runNextAt = performance.now() + RUN_STEP;
    } else {
      runActive = false;
    }

    updatePropAnchor(pose);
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

  /* ---------- 偶发小事件：不用新素材，拿形变场拼低频动作 ----------
     纯正弦叠加看五分钟就腻，所以每隔 9~17 秒插一个小动作：
     整理马尾 / 抬眼看刀 / 换重心。只在待机时触发。 */

  const EVENT_MIN = 9000;
  const EVENT_MAX = 17000;
  const EVENTS = {
    // 整理马尾：头小幅左右两下，发丝跟着甩
    mane(t) {
      const s = Math.sin(t * Math.PI * 2) * Math.sin(t * Math.PI);
      return [0.004 * s, -0.008 * s, 0.028 * s];
    },
    // 抬眼看刀：颈支点小角度上扬，末尾回位
    blade(t) {
      const up = Math.sin(Math.min(1, t * 1.7) * Math.PI * 0.5);
      const back = t > 0.72 ? (t - 0.72) / 0.28 : 0;
      const k = up * (1 - back);
      return [0.0, 0.030 * k, 0.012 * k];
    },
    // 换重心：腰支点做一次不对称倾
    shift(t) {
      const s = Math.sin(t * Math.PI);
      return [0.042 * s, 0.010 * s, 0.014 * s];
    }
  };

  let evName = null;
  let evStart = 0;
  let evDur = 0;
  let evNext = 0;
  const evNow = [0, 0, 0];

  /* ---------- 眨眼：眼皮是画出来的，靠把眼睛那一小块压扁 ---------- */

  let blinkStart = 0;
  let blinkVal = 0;
  let blinkHold = 0;  // 自测用：把眼皮钉在某个开合度

  function blink() {
    if (blinkStart) return;
    blinkStart = performance.now();
    // 偶尔连眨两下，看着更像真人
    if (Math.random() < 0.18) setTimeout(blink, 260);
  }

  function updateBlink(now) {
    // 眼窝坐标是正面待机量出来的，跑姿是侧身低头，眨眼会糊在脸颊上，干脆不眨
    if (curPose === 'run' || curPose === 'run-b' || curPose === 'run-f') {
      blinkVal = 0;
      return;
    }
    if (blinkHold) {
      blinkVal = blinkHold;
      return;
    }
    if (!blinkStart) {
      blinkVal = 0;
      return;
    }
    const t = (now - blinkStart) / BLINK_MS;
    if (t >= 1) {
      blinkStart = 0;
      blinkVal = 0;
      return;
    }
    // 闭得快、睁得慢：0.32 关、剩下 0.68 开
    blinkVal = t < 0.32 ? t / 0.32 : 1 - (t - 0.32) / 0.68;
  }

  function updateEvent(now) {
    if (evName) {
      const t = (now - evStart) / evDur;
      if (t >= 1 || curPose !== 'idle' || document.hidden) {
        evName = null;
        evNow[0] = evNow[1] = evNow[2] = 0;
        evNext = now + EVENT_MIN + Math.random() * (EVENT_MAX - EVENT_MIN);
      } else {
        const v = EVENTS[evName](t);
        evNow[0] = v[0];
        evNow[1] = v[1];
        evNow[2] = v[2];
      }
      return;
    }
    if (curPose !== 'idle' || document.hidden) {
      evNext = now + 4000;
      return;
    }
    if (!evNext) evNext = now + EVENT_MIN;
    if (now < evNext) return;
    const names = Object.keys(EVENTS);
    evName = names[(Math.random() * names.length) | 0];
    evStart = now;
    evDur = 1800 + Math.random() * 900;
  }

  /* ---------- 道具锚点：按当前姿态的头顶位置重排 ----------
     道具是 rig-hud 里 SVG 的 translate(32 62)，那是按水豚头侧定的；
     剑客头更高更小，照搬会压在头发上。这里用和光环同一套量测结果换算。 */

  const headBox = {};

  // 头顶往下 12% 这一段里人物的左右边界
  function measureBox(pose) {
    if (headBox[pose]) return headBox[pose];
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
    const x0 = Math.round(w * 0.2);
    const x1 = Math.round(w * 0.8);
    let top = -1;
    for (let y = 0; y < h && top < 0; y++) {
      for (let x = x0; x < x1; x++) {
        if (data[(y * w + x) * 4 + 3] > 40) {
          top = y;
          break;
        }
      }
    }
    if (top < 0) return null;
    let left = w;
    let right = 0;
    const yEnd = Math.min(h, top + Math.round(h * 0.12));
    for (let y = top; y < yEnd; y++) {
      for (let x = x0; x < x1; x++) {
        if (data[(y * w + x) * 4 + 3] > 40) {
          if (x < left) left = x;
          if (x > right) right = x;
        }
      }
    }
    headBox[pose] = { top: top / h, left: left / w, right: right / w };
    return headBox[pose];
  }

  // 画布像素坐标 → rig-hud 的 200×200 方格
  const KX = (W / H) * 200;
  const toUserX = (fx) => 100 + (fx - CX) * KX;
  const toUserY = (fy) => fy * 200;

  function updatePropAnchor(pose) {
    const box = measureBox(pose);
    if (!box) return;
    const px = toUserX(box.left) - 10;   // 头左侧留一点空，别压到光环左端
    const py = toUserY(box.top) + 2;
    document.body.style.setProperty('--prop-x', `${px.toFixed(1)}px`);
    document.body.style.setProperty('--prop-y', `${py.toFixed(1)}px`);
  }

  window.KnightWarp = {
    setPose,
    setMotion,
    blink,
    debug: () => headTop,
    info: () => ({ gl2, alive: Object.keys(tex), box: headBox, ev: evName, blink: +blinkVal.toFixed(2) }),
    // 自测用：0 睁眼 / 1 闭眼
    setBlink(v) { blinkHold = v; },
    // 自测/演示用：立刻触发一次小事件
    event(name) {
      if (!EVENTS[name]) return false;
      evName = name;
      evStart = performance.now();
      evDur = 2400;
      return true;
    }
  };

  // 贴图加载完后把静态 <img> 藏掉，露出 canvas
  const first = imgs.idle;
  if (first) {
    if (first.complete && first.naturalWidth) setPose(curPose);
    else first.addEventListener('load', () => setPose(curPose), { once: true });
  }
})();