import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aipets-overlay-'));
const configPath = path.join(tempDir, 'config.json');
const port = 18766;
const token = 'overlay-smoke-token';

fs.writeFileSync(configPath, JSON.stringify({ port, token }, null, 2));

const child = spawn(process.execPath, [path.join(root, 'bridge', 'bridge.js')], {
  cwd: root,
  env: {
    ...process.env,
    AIPETS_CONFIG_PATH: configPath
  },
  stdio: ['pipe', 'pipe', 'inherit']
});

let inputBuffer = Buffer.alloc(0);
const messages = [];

child.stdout.on('data', (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  while (inputBuffer.length >= 4) {
    const length = inputBuffer.readUInt32LE(0);
    if (inputBuffer.length < 4 + length) return;
    const raw = inputBuffer.subarray(4, 4 + length).toString('utf8');
    inputBuffer = inputBuffer.subarray(4 + length);
    try {
      messages.push(JSON.parse(raw));
    } catch {
    }
  }
});

function send(message) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  child.stdin.write(Buffer.concat([header, payload]));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForMessage(type) {
  for (let i = 0; i < 30; i += 1) {
    const found = messages.find((message) => message.type === type);
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`等待 Native Messaging 消息超时：${type}`);
}

try {
  send({ type: 'HELLO' });
  await waitForMessage('CONFIG');

  send({ type: 'OPEN_PET', state: 'waiting' });
  const petStatus = await waitForMessage('PET_STATUS');
  assert.equal(petStatus.open, true, '悬浮宠物应成功启动');

  const response = await fetch(`http://127.0.0.1:${port}/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      source: 'overlay-test',
      state: 'success',
      title: '悬浮宠物测试',
      message: '状态转发正常'
    })
  });
  assert.equal(response.status, 200);

  send({ type: 'CLOSE_PET' });
  await sleep(500);
  console.log('悬浮宠物冒烟测试通过。');
} catch (error) {
  console.error(`悬浮宠物冒烟测试失败：${error.stack || error.message}`);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
  fs.rmSync(tempDir, { recursive: true, force: true });
}
