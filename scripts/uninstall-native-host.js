import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOST_NAME = 'com.aipets.bridge';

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

  throw new Error(`暂不支持自动卸载于 ${process.platform}。`);
}

try {
  const manifestPath = path.join(getChromeNativeHostDir(), `${HOST_NAME}.json`);
  if (fs.existsSync(manifestPath)) {
    fs.unlinkSync(manifestPath);
    console.log(`已移除：${manifestPath}`);
  } else {
    console.log(`未找到：${manifestPath}`);
  }

  if (process.platform === 'win32') {
    const registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
    const reg = spawnSync('reg', ['delete', registryKey, '/f'], { stdio: 'inherit' });
    if (reg.error || reg.status !== 0) {
      throw new Error(`移除 Chrome Native Messaging 注册表项失败：${reg.error?.message || reg.status}`);
    }
    console.log(`已移除注册表项：${registryKey}`);
  }
} catch (error) {
  console.error(`卸载失败：${error.message}`);
  process.exit(1);
}
