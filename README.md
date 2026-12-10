# 噼里啪啦 - AI 任务状态伴侣

一个 Chrome MV3 扩展，把 Workbuddy 和豆包的任务状态接到浏览器，用图标、噼里啪啦悬浮宠物和系统通知提醒你。

支持六种状态：

- `idle`：待机
- `thinking`：思考中
- `running`：工作中
- `waiting`：需要确认
- `success`：完成
- `error`：失败

`thinking` 和 `running` 只更新图标与宠物，不弹通知；`waiting`、`success`、`error` 会按状态播放不同提示音。

## 架构

```text
通用通知 skill / Workbuddy
  ↓ HTTP POST /notify
本机桥 Native Host
  ↓ Native Messaging              ↓ stdin JSON
Chrome 扩展                      原生悬浮宠物窗口
  ↓
图标 / 系统通知 / 历史
```

本机桥是一个独立 Node.js 程序，同时作为 Chrome Native Messaging host 运行。它在扩展 popup 点击「启动本机桥」后由 Chrome 拉起，不需要用户手动执行 `node bridge.js`。

「打开噼里啪啦」会由本机桥启动一个原生悬浮窗口（macOS 用 Swift，Windows 用 Electron）。这个窗口无边框、透明、置顶、可跨桌面显示，不依赖 Chrome 窗口，因此不会被普通浏览器窗口遮挡；透明区域鼠标穿透，只有宠物本体可以拖动。

两个平台加载的是同一份动画宠物页 `extension/pet`（安装时复制到 `~/.aipets/runtime/pet`），所以六种状态的动画、表情、头顶光环完全一致。

## 环境要求

- Node.js 20 或更高版本
- Chrome 116 或更高版本
- macOS 悬浮宠物需要 Xcode Command Line Tools 中的 `swiftc`；Windows 悬浮宠物需要 `npm install`（使用 Electron）
- 自动安装脚本支持 macOS / Linux / Windows，原生置顶悬浮宠物支持 macOS 与 Windows

## 快速开始

1. 安装依赖检查：

   ```bash
   node -v
   ```

2. 打开 `chrome://extensions`，开启开发者模式。

3. 点击「加载已解压的扩展程序」，选择：

   ```text
   extension/
   ```

4. 在扩展详情页复制扩展 ID。

5. 在项目根目录安装 Native Messaging host：

   ```bash
   npm run install:host -- <扩展ID>
   ```

   安装脚本会把本机桥复制到 `~/.aipets/runtime`。Windows 下会自动写入注册表，无需管理员权限；macOS 下还会调用 `swiftc` 编译原生悬浮窗口。

6. 完全退出并重新打开 Chrome，让 Native Messaging 注册生效。

7. 打开扩展 popup，点击「启动本机桥」。

8. 首次启动后，本机桥会生成 Token 并自动同步到 popup。

9. 运行冒烟测试：

   ```bash
   npm run test:smoke
   ```

详细说明见：

- `docs/安装说明.md`
- `docs/接入说明.md`
- `skills/aipets-notify/skill.md`

## 二期 Demo：让宠物更生动

仓库里已有一版可跑的二期动效 demo，用来验证方向：

- **眼神跟随**：眼球位移和轻微歪头由 JS 写 CSS 变量驱动。Windows 悬浮窗由主进程轮询全局光标（`overlay/win/preload.cjs` → `pet:cursor`），macOS 由 Swift 每 100ms 推送窗口内坐标。
- **随机眨眼**：2.4~6.2 秒随机一次，不再固定 5.2 秒。
- **待机小动作**：张望 / 抖耳 / 打哈欠 / 伸懒腰 / 舔爪 / 抖毛，6~12 秒随机一个，互斥不叠加。
- **打瞌睡**：待机 80 秒后睡着（Zzz + 眯眼），鼠标一动就惊醒，带一个起身的小动作。
- **尺寸连续可调**：popup「宠物形象 → 大小」是滑块，100%（一期大小，166px）到 300%，拖动即预览；悬浮窗与内置宠物窗口按同一比例放大，保持右下角不动，旁白气泡、Zzz、爱心等固定尺寸元素跟着等比放大。旧配置里的 `small / medium / large` 会自动映射成 100% / 115% / 130%。
- **动效强度**：安静（只留呼吸和眨眼）/ 标准 / 活泼。
- **长时状态演进**：工作 18s 后敲得更急，45s 后冒汗并左右偷看；等待 12s 后招手更急、感叹号更躁；思考 30s 后头顶问号更大、闪得更勤。
- **思考姿态**：站着、双手在身前轻轻交叠，头往斜上方抬起、眼睛跟着看过去；光环隐藏，头顶换成一个大问号，缓慢浮动并忽明忽暗。
- **连续成功**：120 秒内再次成功算连击，连击 ≥3 切到彩带庆祝，头顶标牌显示「连击 ×N」。
- **摸头亲密度**：点宠物脸会闭眼享受、冒爱心，次数存本地。5 次「熟悉」、20 次「亲密」、50 次「黏人」，亲密以上待机小动作更密。popup 里能看到当前亲密度。
- **尾巴**：身体右后方一条短尾，待机时随呼吸轻摆（3.9s），工作时快速摇（1.1s），等待时隔几秒抽两下，思考时慢半拍（5.2s，久思考变 3.4s），出错时垂下来，打瞌睡时往下一坠。
- **体积光影**：身体和头各叠一层"边缘压暗 + 内侧补光"，再加一道脖颈接缝阴影，让原来的纯色块有圆润的体积感；纯 SVG 渐变叠色，不用 filter，300% 大尺寸也不掉帧。
- **次级动效**：耳朵、肚子、头比身体的呼吸慢半拍（错开 0.1~0.3s、幅度很小），呼吸时不再是一整块一起缩放。
- **情绪层**（和状态解耦）：状态管"在干什么"，情绪管"心情"。开心 / 好奇 / 低落 / 困倦只改腮红、眉毛、光环亮度和尾巴节奏，不换姿势，所以能叠在任何状态上。完成→开心 9 秒、失败→低落 8 秒、等待→好奇，待机太久自动犯困，亲密度到「亲密」以上默认偏开心。
- **分区摸头**：点头顶是闭眼享受 + 三颗爱心；点左右脸颊会歪头、眯起那侧的眼睛、只冒一颗爱心。1.8 秒内连摸三下算连击，冒一整圈爱心并轻轻晃两下。
- **状态过渡**：切换状态时先给本体一个 0.4 秒左右的小动作（起跳 / 弹一下 / 垮下去 / 探一下 / 沉下来），不再是瞬间换姿势。
- **时间感知**：按系统时间分清晨 / 白天 / 黄昏 / 夜里四段，只改气氛不改状态——夜里色调偏冷、光环变暗、眨眼更慢（×1.4）、犯困来得更早（45 秒缩到 20 秒），换时段还会打个招呼（「夜深了，早点休息」）。
- **成就配饰**：摸头攒够次数自动戴上并庆祝一次——5 次解锁耳侧小雏菊、50 次解锁小皇冠（戴王冠时光环自动让位）。

预览方式：

1. 直接把 `extension/pet/_demo.html` 拖进 Chrome，或访问 `chrome-extension://<扩展ID>/pet/_demo.html`。
2. 状态、大小（滑块 100%–300%）、强度、皮肤都能实时切换，还能手动触发眨眼、摸头、打瞌睡、叫醒，以及直接摆出「工作 45s+」「连击庆祝」等长时形态。

注意：

- 原生悬浮窗加载的是安装时复制到 `~/.aipets/runtime/pet` 的副本。改完 `extension/pet` 后需要重新执行一次 `npm run install:host -- <扩展ID>`；macOS 会顺带重新编译 Swift 壳。
- 宠物脸部是摸头热区（`-webkit-app-region: no-drag`），拖窗口请抓身体或耳朵。
- 摸头次数存在 localStorage：内置宠物窗口（`chrome-extension://`）和原生悬浮窗（`file://`）是两个来源，计数各自独立。

## 目录结构

```text
extension/            Chrome MV3 扩展
bridge/               本机桥 / Native Messaging host
overlay/             原生置顶悬浮宠物（macOS Swift / Windows Electron）
scripts/              安装与测试脚本
skills/aipets-notify/ 通用通知 skill 交付说明
docs/                 需求和交付文档
```

## 本机桥接口

默认地址：

```text
http://127.0.0.1:8766/notify
```

请求方法：

```text
POST
```

支持状态：

```text
idle / thinking / running / waiting / success / error
```

完整字段说明见 `docs/接入说明.md`。
