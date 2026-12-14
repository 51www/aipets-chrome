/* 工具注册表：列表顺序就是 HUD 优先级（越靠前越优先占气泡/药丸）。 */

import * as runtime from './runtime.js';
import microbreak from './microbreak.js';
import pomodoro from './pomodoro.js';
import nightwrap from './nightwrap.js';
import water from './water.js';
import stretch from './stretch.js';
import shutdown from './shutdown.js';

const tools = [microbreak, pomodoro, stretch, nightwrap, water, shutdown];

export const TOOL_IDS = tools.map((tool) => tool.id);

export function getTool(id) {
  return tools.find((tool) => tool.id === id) || null;
}

export function listTools() {
  return tools;
}

async function buildHud() {
  let pill = null;
  let mood = null;

  for (const tool of tools) {
    if (typeof tool.hud !== 'function') continue;
    let part = null;
    try {
      part = await tool.hud();
    } catch (error) {
      console.warn(`[tools] ${tool.id} 生成 HUD 失败`, error);
    }
    if (!part) continue;
    if (!pill && part.pill) pill = part.pill;
    if (part.mood && (!mood || (part.mood.endsAt || 0) > (mood.endsAt || 0))) mood = part.mood;
  }

  return { pill, mood };
}

export async function initTools() {
  runtime.setHudBuilder(buildHud);
  for (const tool of tools) {
    if (typeof tool.init === 'function') {
      try {
        await tool.init();
      } catch (error) {
        console.warn(`[tools] ${tool.id} 初始化失败`, error);
      }
    }
  }
  for (const tool of tools) {
    if (typeof tool.bootstrap === 'function') {
      try {
        await tool.bootstrap();
      } catch (error) {
        console.warn(`[tools] ${tool.id} 恢复失败`, error);
      }
    }
  }
  await runtime.refreshHud();
}

export async function onToolAlarm(alarmName) {
  if (!alarmName.startsWith('tool:')) return false;
  const [, id, slot] = alarmName.split(':');
  const tool = getTool(id);
  if (!tool || typeof tool.onAlarm !== 'function') return false;
  try {
    await tool.onAlarm(slot);
  } catch (error) {
    console.warn(`[tools] ${id}/${slot} 处理失败`, error);
  }
  return true;
}

export async function runToolCommand(id, command, payload) {
  const tool = getTool(id);
  if (!tool) return { ok: false, error: `未知工具：${id}` };
  const handler = tool.commands?.[command];
  if (typeof handler !== 'function') return { ok: false, error: `未知命令：${command}` };
  try {
    const result = await handler(payload);
    return result || { ok: true };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function getToolConfig(id) {
  const tool = getTool(id);
  if (!tool) return null;
  const stored = await runtime.getToolConfig(id, tool.defaults || {});
  return tool.sanitize ? tool.sanitize(stored) : stored;
}

export async function updateToolConfig(id, partial = {}) {
  const tool = getTool(id);
  if (!tool) return { ok: false, error: `未知工具：${id}` };
  const current = await runtime.getToolConfig(id, tool.defaults || {});
  const merged = { ...current, ...partial };
  const next = tool.sanitize ? tool.sanitize(merged) : merged;
  await runtime.setToolConfig(id, next);

  // 配置变了，让工具按新参数重排闹钟
  if (typeof tool.bootstrap === 'function') {
    try {
      await tool.bootstrap();
    } catch (error) {
      console.warn(`[tools] ${id} 重新排程失败`, error);
    }
  }
  await runtime.refreshHud();
  return { ok: true, config: next };
}

export async function describeTools() {
  const list = [];
  for (const tool of tools) {
    if (typeof tool.describe !== 'function') continue;
    try {
      list.push(await tool.describe());
    } catch (error) {
      list.push({ id: tool.id, name: tool.name, icon: tool.icon, text: '状态读取失败', enabled: false });
    }
  }
  return list;
}

export async function resumeTools() {
  const pomodoro = getTool('pomodoro');
  const micro = getTool('microbreak');
  try {
    if (typeof pomodoro?.reconcile === 'function') await pomodoro.reconcile();
    if (typeof micro?.bootstrap === 'function') await micro.bootstrap();
  } catch (error) {
    console.warn('[tools] 恢复计时失败', error);
  }
  await runtime.refreshHud();
}

export async function getToolsSnapshot() {
  const [configs, state, descriptions] = await Promise.all([
    runtime.getToolConfigs(),
    runtime.getRuntimeAll(),
    describeTools()
  ]);
  return { configs, state, descriptions, hud: runtime.getLastHud() };
}