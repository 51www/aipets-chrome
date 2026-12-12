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
  const POSES = ['idle', 'think', 'run', 'win', 'sad', 'doze', 'wave', 'draw', 'sheath', 'sit', 'crouch', 'lookback', 'pant', 'wipe', 'drink', 'gaze', 'leave'];

  // 这几张不是"按状态站着"，而是专用动作立绘：画面本身已经摆好姿势，
  // 眨眼要画在眼睛上（低头/侧脸/闭眼时会对不齐），所以一并关掉；
  // 动作只演两三秒，没有眨眼也看不出来。
  const NO_BLINK = new Set(['pant', 'wipe', 'drink', 'gaze', 'leave']);

  // 每个姿态一套形变参数：amp 位移幅度 / speed 频率 / breath 呼吸权重
  // head：头部衰减（1 = 全幅）。头离腰支点最远，幅度一大整颗头会横着滑，
  // 看起来就像纸片在平移，所以幅度大的姿态都要压。
  const PARAM = {
    idle: { amp: 1.0, speed: 1.0, breath: 1.0 },
    think: { amp: 0.85, speed: 0.9, breath: 0.95, head: 0.75 },
    // 工作（前冲跑）：头偏在中轴左边，幅度一大就成纸片，只留身体重心和发丝
    run: { amp: 1.15, speed: 2.2, breath: 1.05, head: 0.5 },
    win: { amp: 1.8, speed: 2.0, breath: 1.6, head: 0.5 },
    sad: { amp: 0.55, speed: 0.7, breath: 0.7, head: 0.85 },
    doze: { amp: 0.75, speed: 0.55, breath: 1.4, head: 0.75 },
    wave: { amp: 1.3, speed: 1.2, breath: 1.0, head: 0.55 },
    // 拔刀：动作快、幅度中，像一次短促的蓄力
    draw: { amp: 1.7, speed: 2.1, breath: 1.2, head: 0.45 },
    // 守候：比待机更静，只有呼吸
    sheath: { amp: 0.62, speed: 0.75, breath: 0.9, head: 0.8 },
    // 席地而坐：动作收得很小，只有呼吸和一点点歪头
    sit: { amp: 0.7, speed: 0.6, breath: 1.35, head: 0.8 },
    // 蹲着缓一缓：整个人缩成一团，呼吸浅、几乎不动，只有极小的起伏
    crouch: { amp: 0.42, speed: 0.5, breath: 0.75, head: 0.9 },
    // 回头看一眼：头已经转过去了，身体别跟着晃，几乎只剩呼吸
    lookback: { amp: 0.5, speed: 0.85, breath: 0.9, head: 0.55 },
    // 弯腰喘气：画里已经俯身了，形变只留急促的胸腹起伏，几乎不晃
    pant: { amp: 0.34, speed: 0.5, breath: 1.9, head: 0.85 },
    // 抬手擦汗：站得直一点，呼吸稍微收着
    wipe: { amp: 0.42, speed: 0.55, breath: 1.5, head: 0.85 },
    // 端杯喝水：站定小口抿，只有胸腹的慢呼吸和一点点手部起伏
    drink: { amp: 0.55, speed: 0.7, breath: 1.35, head: 0.82 },
    // 搭手远眺：头已经转向左侧，头别跟着晃，留一点呼吸和身体重心
    gaze: { amp: 0.5, speed: 0.8, breath: 1.1, head: 0.55 },
    // 拎包下班：身体侧转、要动的样子，幅度稍大但别甩起来
    leave: { amp: 0.8, speed: 0.95, breath: 1.05, head: 0.7 }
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
    uniform float uFat;    // 疲劳喘息：0 = 正常，1 = 停步大喘气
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
      float wb = smoothstep(0.44, 0.76, h);
      // 喘气时整个人站住不动了，重心晃动的幅度要压下去，否则一边大喘一边还在晃很假
      float bend = sin(uT * 0.86) * 0.048 * uAmp * wb * (1.0 - 0.6 * uFat) + uEv.x * wb;
      vec2 q = uv - vec2(uCx, uWaist);
      float sb = sin(bend);
      float cb = cos(bend);
      uv = vec2(uCx, uWaist) + vec2(q.x * cb - q.y * sb, q.x * sb + q.y * cb);

      // ---- 2. 颈支点：头部再多偏一点，落在腰部动作之后，形成跟随 ----
      // 过渡带压到下颌/脖子（0.66~0.76），头本身作为一个整体转，脸内部不产生形变
      float wn = smoothstep(0.66, 0.76, h) * uHead;
      float ph = uT * 0.86 - 0.55;
      float nod = sin(ph) * 0.050 * uAmp * wn + uEv.y * wn;
      vec2 r = uv - vec2(uCx, uNeck);
      float sn = sin(nod);
      float cn = cos(nod);
      uv = vec2(uCx, uNeck) + vec2(r.x * cn - r.y * sn, r.x * sn + r.y * cn);
      // 歪头之外再来一点真·点头：整颗头沿颈轴微沉，跟歪头错开四分之一拍
      uv.y += sin(ph + 1.55) * 0.009 * uAmp * wn + uEv.y * 0.35 * wn;

      // ---- 3. 发丝：只甩头顶那一撮（0.86 以上全是头发，不会碰到脸） ----
      // 原来的过渡带压在 0.64~0.78，正好横跨下巴到眼睛，整张脸会被横向抹开
      float wh = smoothstep(0.86, 0.92, h) * uHead;
      uv.x += sin(uT * 1.05 - 1.15) * 0.014 * uAmp * wh + uEv.z * wh;

      // ---- 4. 呼吸：胸腹容积变化，纵向起伏 ----
      float belly = smoothstep(0.38, 0.62, h) * (1.0 - smoothstep(0.68, 0.88, h));
      uv.y += sin(uT * 1.35) * 0.010 * uBreath * belly;

      // ---- 5. 头部起伏：呼吸带起来的点头，比身体晚一拍，整颗头一起沉 ----
      uv.y += sin(uT * 1.35 - 0.8) * 0.005 * uBreath * smoothstep(0.66, 0.76, h) * uHead;

      // ---- 6. 疲劳喘息：上半身前俯、肩沉，胸腹换成快呼吸，头跟着一沉一沉 ----
      // 一个周期里 3 次急促呼吸，读起来是"跑累了站住喘两口"，不是慢呼吸
      if (uFat > 0.001) {
        float pant = sin(uT * 3.4);
        // 上身前俯（腰以下不动，脚还踩在原地）
        uv.y -= 0.026 * uFat * smoothstep(0.42, 0.78, h);
        // 肩头往下垮一点
        uv.y -= 0.012 * uFat * smoothstep(0.56, 0.74, h);
        // 横膈膜的急促起伏，幅度比平时呼吸大
        uv.y += pant * 0.026 * uFat * belly;
        // 头随喘气下沉、回抬，比胸腔晚半拍
        uv.y += sin(uT * 3.4 - 0.55) * 0.017 * uFat * smoothstep(0.64, 0.78, h) * uHead;
      }

      // ---- 7. 眨眼放到取色之后做（见下方 uBlink 处理）----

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
  const MAX_TEX = 2;    // 当前姿态 + 上一姿态，其余删掉重传，省显存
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
  let fat = 0;        // 当前喘息强度（每帧向 fatTarget 缓动，避免"啪"地切换）
  let fatTarget = 0;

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
      fat: gl.getUniformLocation(prog, 'uFat'),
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
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    } catch (error) {
      // file:// 贴图在个别 WebView 里可能被判跨域，纹理上传失败就继续用静态 <img>
      console.warn('[rig-warp] texImage2D 失败，保持静态贴图：', error);
      gl.deleteTexture(t);
      return null;
    }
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
    // 喘息强度做指数缓动：进 0.35s、退 0.5s 左右，看不出开关
    fat += (fatTarget - fat) * (fatTarget > fat ? 0.09 : 0.06);
    if (Math.abs(fatTarget - fat) < 0.004) fat = fatTarget;
    gl.uniform1f(uni.fat, fat);
    updateBlink(now);
    // 低头/抬手的立绘上眼窝坐标会偏，宁可这几帧不眨，也不要在脸上抹一块
    gl.uniform1f(uni.blink, NO_BLINK.has(curPose) ? 0 : blinkVal);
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
    // 头本身偏离中轴的姿态（比如弯腰喘气），光环要跟着横移，否则会飘在空处
    const hx = measureHeadCx(pose);
    if (hx != null) halo.style.left = `${(50 + (hx - CX) * (W / H) * 100).toFixed(2)}%`;
    if (gl) updateEye(t, pose);
  }

  // WKWebView 从 file:// 加载时，webp 贴图可能被判成跨域，
  // 2D canvas 读像素会抛 SecurityError。统一在这里兜底：读不到就返回 null，
  // 光环/道具/汗珠退回默认位置，静态贴图和形变动画仍可正常工作。
  function readPixels(img, w, h) {
    try {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0, w, h);
      return g.getImageData(0, 0, w, h).data;
    } catch (error) {
      console.warn('[rig-warp] getImageData 失败，使用默认锚点：', error);
      return null;
    }
  }

  // 发顶往下 18% 那条带子里的 alpha 横向中心 —— 比整张图的包围盒稳，
  // 弯腰的姿态里剑身、衣摆都会把包围盒拉偏
  const headCx = {};
  function measureHeadCx(pose) {
    if (headCx[pose] !== undefined) return headCx[pose];
    const img = imgs[pose];
    if (!img || !img.complete || !img.naturalWidth) return null;
    const top = measureHead(pose);
    if (top == null) return null;
    const s = 0.25;
    const w = Math.round(W * s);
    const h = Math.round(H * s);
    const data = readPixels(img, w, h);
    if (!data) {
      headCx[pose] = null;
      return null;
    }
    const y0 = Math.round(h * top);
    const y1 = Math.min(h - 1, Math.round(h * (top + 0.18)));
    let lo = -1;
    let hi = -1;
    for (let y = y0; y <= y1; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 60) {
          if (lo < 0 || x < lo) lo = x;
          if (x > hi) hi = x;
        }
      }
    }
    headCx[pose] = lo < 0 ? null : (lo + hi) / 2 / w;
    return headCx[pose];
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
    if (headTop[pose] !== undefined) return headTop[pose];
    const img = imgs[pose];
    if (!img || !img.complete || !img.naturalWidth) return null;
    const s = 0.25;
    const w = Math.round(W * s);
    const h = Math.round(H * s);
    const data = readPixels(img, w, h);
    if (!data) {
      headTop[pose] = null;
      return null;
    }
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
    if (headBox[pose] !== undefined) return headBox[pose];
    const img = imgs[pose];
    if (!img || !img.complete || !img.naturalWidth) return null;
    const s = 0.25;
    const w = Math.round(W * s);
    const h = Math.round(H * s);
    const data = readPixels(img, w, h);
    if (!data) {
      headBox[pose] = null;
      return null;
    }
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

  /* 汗珠要贴在"太阳穴"上，而头框的右边界其实被马尾占了，直接用会飘到头发里。
     所以在头部区域里扫一遍肤色像素：取最右一列肤色和肤色行的中位数，
     就是脸的右缘（＝太阳穴）位置。每个姿态扫一次，结果缓存。 */
  /* 汗珠要贴在太阳穴/脸颊上。头框右边界被马尾占着，直接换算会飘进头发里；
     自动扫肤色在跑姿（整个人前倾、头发压着脸）时又容易扫到脖子和胸口。
     跑姿是唯一需要出汗的姿态，索性按画布比例写死一个点：
     脸颊右缘 ≈ (0.20, 0.19)，往外挪一点点就是太阳穴下方。 */
  const SWEAT_FIX = {
    run: { x: 0.205, y: 0.181 }
  };

  const faceBox = {};

  function measureFace(pose) {
    if (faceBox[pose] !== undefined) return faceBox[pose];
    const img = imgs[pose];
    if (!img || !img.complete || !img.naturalWidth) return null;
    const s = 0.25;
    const w = Math.round(W * s);
    const h = Math.round(H * s);
    const data = readPixels(img, w, h);
    if (!data) {
      faceBox[pose] = null;
      return null;
    }
    const yLo = Math.round(h * 0.07);
    const yEnd = Math.round(h * 0.21);
    let right = -1;
    let rightY = 0;
    let count = 0;
    for (let y = yLo; y < yEnd; y++) {
      for (let x = w - 1; x >= 0; x--) {
        const i = (y * w + x) * 4;
        if (data[i + 3] < 200) continue;
        const r = data[i];
        const gg = data[i + 1];
        const b = data[i + 2];
        // 皮肤：暖白偏黄，明显比蓝通道亮，且不是纯白高光
        if (r > 205 && gg > 160 && b > 140 && r - b > 28 && r - gg < 70) {
          if (x > right) {
            right = x;
            rightY = y;
          }
          count++;
          break;
        }
      }
    }
    if (right < 0 || !count) {
      faceBox[pose] = null;
      return null;
    }
    faceBox[pose] = { x: right / w, y: rightY / h, n: count };
    return faceBox[pose];
  }

  function updatePropAnchor(pose) {
    const box = measureBox(pose);
    if (!box) return;
    const px = toUserX(box.left) - 10;   // 头左侧留一点空，别压到光环左端
    const py = toUserY(box.top) + 2;
    document.body.style.setProperty('--prop-x', `${px.toFixed(1)}px`);
    document.body.style.setProperty('--prop-y', `${py.toFixed(1)}px`);
    // 汗珠从太阳穴往下淌：跑姿用写死的点，其余姿态退回头框右缘
    const fix = SWEAT_FIX[pose];
    const face = fix ? null : measureFace(pose);
    let sx;
    let sy;
    if (fix) {
      sx = 50 + (fix.x - CX) * (W / H) * 100;
      sy = fix.y * 100;
    } else if (face) {
      sx = 50 + (face.x - CX) * (W / H) * 100 + 0.6;
      sy = face.y * 100 + 3.4;
    } else {
      sx = 50 + (box.right - CX) * (W / H) * 100 - 1;
      sy = box.top * 100 + 3.2;
    }
    document.body.style.setProperty('--sweat-x', `${sx.toFixed(1)}%`);
    document.body.style.setProperty('--sweat-y', `${sy.toFixed(1)}%`);
  }

  window.KnightWarp = {
    setPose,
    setMotion,
    blink,
    debug: () => headTop,
    info: () => ({ gl2, alive: Object.keys(tex), box: headBox, ev: evName, fat: +fat.toFixed(2), blink: +blinkVal.toFixed(2) }),
    // 自测用：0 睁眼 / 1 闭眼
    setBlink(v) { blinkHold = v; },
    // 疲劳喘息：1 = 站住大喘气（快呼吸 + 上身下沉 + 重心停摆），0 = 恢复跑动
    setFatigue(v) {
      fatTarget = Math.max(0, Math.min(1, Number(v) || 0));
      return fatTarget;
    },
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