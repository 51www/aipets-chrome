import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HOST_NAME = 'com.aipets.bridge';
const extensionId = process.argv[2];

if (!extensionId || !/^[a-p]{32}$/.test(extensionId)) {
  console.error('用法：npm run install:host -- <Chrome扩展ID>');
  console.error('扩展 ID 可在 chrome://extensions 打开开发者模式后查看。');
  process.exit(1);
}

function getChromeNativeHostDir() {
  if (process.env.AIPETS_CHROME_NATIVE_HOST_DIR) {
    return process.env.AIPETS_CHROME_NATIVE_HOST_DIR;
  }

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts');
  }

  if (process.platform === 'linux') {
    return path.join(os.homedir(), '.config', 'google-chrome', 'NativeMessagingHosts');
  }

  if (process.platform === 'win32') {
    return path.join(os.homedir(), '.aipets', 'runtime');
  }

  throw new Error(`暂不支持自动安装到 ${process.platform}。`);
}

function escapeShellPath(value) {
  return JSON.stringify(value);
}

function install() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const runtimeDir = path.join(os.homedir(), '.aipets', 'runtime');
  const runtimeBridgeDir = path.join(runtimeDir, 'bridge');
  const binDir = path.join(runtimeDir, 'bin');
  const bridgeEntry = path.join(runtimeBridgeDir, 'bridge.js');
  const isWindows = process.platform === 'win32';
  const wrapperPath = path.join(binDir, isWindows ? `${HOST_NAME}.cmd` : HOST_NAME);
  const manifestPath = path.join(getChromeNativeHostDir(), `${HOST_NAME}.json`);
  const launchLogPath = path.join(os.homedir(), '.aipets', 'native-host.log');
  const quotePath = (value) => (isWindows ? `"${value}"` : JSON.stringify(value));

  fs.rmSync(runtimeBridgeDir, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.cpSync(path.join(root, 'bridge'), runtimeBridgeDir, {
    recursive: true,
    filter: (source) => path.basename(source) !== 'bin'
  });
  fs.writeFileSync(
    path.join(runtimeDir, 'package.json'),
    `${JSON.stringify({ name: 'aipets-bridge-runtime', version: '0.1.0', private: true, type: 'module' }, null, 2)}\n`,
    'utf8'
  );

  const overlayDir = path.join(runtimeDir, 'overlay');
  fs.rmSync(overlayDir, { recursive: true, force: true });
  fs.cpSync(path.join(root, 'overlay'), overlayDir, { recursive: true });

  // 动画宠物页与悬浮窗共用，macOS 的 Swift 壳和 Windows 的 Electron 壳都从这里加载
  const petDir = path.join(runtimeDir, 'pet');
  fs.rmSync(petDir, { recursive: true, force: true });
  fs.cpSync(path.join(root, 'extension', 'pet'), petDir, { recursive: true });

  if (isWindows) {
    // 记录仓库路径，让 runtime 里的本机桥能找到仓库中的 Electron 悬浮窗
    fs.writeFileSync(path.join(overlayDir, 'dev-repo.json'), `${JSON.stringify({ repo: root }, null, 2)}\n`, 'utf8');
  }

  if (process.platform === 'darwin') {
    const overlayBinary = path.join(overlayDir, 'AIPetsOverlay');
    const compile = spawnSync(
      'swiftc',
      ['-O', '-o', overlayBinary, path.join(overlayDir, 'main.swift'), '-framework', 'AppKit', '-framework', 'WebKit'],
      { stdio: 'inherit' }
    );
    if (compile.error) {
      throw new Error(`无法调用 swiftc 编译悬浮宠物：${compile.error.message}`);
    }
    if (compile.status !== 0) {
      throw new Error('悬浮宠物编译失败，请确认已安装 Xcode Command Line Tools');
    }
    fs.chmodSync(overlayBinary, 0o755);
  }

  fs.mkdirSync(binDir, { recursive: true });
  // 日志写入必须容错：Chrome 会并发拉起多个 wrapper，多个 cmd 同时 `>>` 同一文件
  // 会触发「另一个程序正在使用此文件」，一旦重定向失败，后面的 node 根本不会执行，
  // 桥起不来就报 "Error when communicating with the native messaging host"。
  // 把 stderr 先指向 nul 再追加日志，失败被吞掉；node 那行同样丢弃 stderr，
  // 保证启动永不依赖日志文件是否可写（桥自身有 bridge.log，诊断不缺）。
  const wrapperLines = isWindows
    ? [
      '@echo off',
      `echo [%DATE% %TIME%] wrapper launched 2>nul >> ${quotePath(launchLogPath)}`,
      `echo ORIGIN=%1 2>nul >> ${quotePath(launchLogPath)}`,
      `${quotePath(process.execPath)} ${quotePath(bridgeEntry)} %* 2>nul`,
      ''
    ]
    : [
      '#!/bin/sh',
      `LOG=${escapeShellPath(launchLogPath)}`,
      'mkdir -p "$(dirname "$LOG")" 2>/dev/null',
      '{',
      '  printf \'[%s] wrapper launched\\n\' "$(date)"',
      '  printf \'ORIGIN=%s\\n\' "$1"',
      '  printf \'HOME=%s\\n\' "$HOME"',
      '  printf \'PATH=%s\\n\' "$PATH"',
      '  printf \'PWD=%s\\n\' "$(pwd)"',
      '} >> "$LOG" 2>/dev/null',
      `exec ${escapeShellPath(process.execPath)} ${escapeShellPath(bridgeEntry)} "$@" 2>> "$LOG"`,
      ''
    ];
  fs.writeFileSync(wrapperPath, wrapperLines.join('\n'), 'utf8');
  fs.chmodSync(wrapperPath, 0o755);

  const manifest = {
    name: HOST_NAME,
    description: 'AI 任务状态伴侣噼里啪啦本机桥',
    path: wrapperPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`]
  };

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  if (isWindows) {
    const registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
    const reg = spawnSync('reg', ['add', registryKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], {
      stdio: 'inherit'
    });
    if (reg.error || reg.status !== 0) {
      throw new Error(`写入 Chrome Native Messaging 注册表失败：${reg.error?.message || reg.status}`);
    }
    console.log(`注册表位置：${registryKey}`);
  }

  console.log('Native Messaging Host 安装完成。');
  console.log(`运行目录：${runtimeDir}`);
  console.log(`清单文件：${manifestPath}`);
  console.log(`启动程序：${wrapperPath}`);
  console.log(`悬浮宠物：${path.join(overlayDir, 'AIPetsOverlay')}`);
  console.log(`允许来源：chrome-extension://${extensionId}/`);
}

try {
  install();
} catch (error) {
  console.error(`安装失败：${error.message}`);
  process.exit(1);
}
