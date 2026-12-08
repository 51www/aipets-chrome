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
