import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aipets-smoke-'));
const configPath = path.join(tempDir, 'config.json');
const port = 18765;
const token = 'smoke-test-token';

fs.writeFileSync(configPath, JSON.stringify({ port, token }, null, 2));

const child = spawn(process.execPath, [path.join(root, 'bridge', 'bridge.js')], {
  cwd: root,
  env: {
    ...process.env,
    AIPETS_CONFIG_PATH: configPath
  },
  stdio: ['pipe', 'pipe', 'pipe']
});

let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {
    }
    await sleep(100);
  }
  throw new Error(`本机桥启动超时：${stderr}`);
}

try {
  await waitForHealth();

  const bad = await fetch(`http://127.0.0.1:${port}/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'wrong', state: 'success', title: '错误 Token' })
  });
  assert.equal(bad.status, 401, '错误 Token 应返回 401');

  const states = ['idle', 'thinking', 'running', 'waiting', 'success', 'error'];
  const baseTs = Math.floor(Date.now() / 1000);

  for (let index = 0; index < states.length; index += 1) {
    const state = states[index];
    const response = await fetch(`http://127.0.0.1:${port}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        source: 'smoke-test',
        state,
        title: '冒烟测试',
        message: `状态：${state}`,
        taskId: 'smoke-1',
        progress: state === 'running' ? 0.4 : undefined,
        ts: baseTs + index
      })
    });
    const body = await response.json();
    assert.equal(response.status, 200, `${state} 应返回 200`);
    assert.equal(body.ok, true);
    assert.equal(body.taskId, 'smoke-1');
    assert.equal(body.state, state);
  }

  const invalid = await fetch(`http://127.0.0.1:${port}/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      source: 'smoke-test',
      state: 'unknown',
      title: '非法状态',
      taskId: 'smoke-invalid'
    })
  });
  assert.equal(invalid.status, 400, '非法状态应返回 400');

  console.log('本机桥六状态冒烟测试通过。');
} catch (error) {
  console.error(`冒烟测试失败：${error.stack || error.message}`);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
  fs.rmSync(tempDir, { recursive: true, force: true });
}
