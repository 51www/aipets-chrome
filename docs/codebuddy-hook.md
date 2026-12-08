# CodeBuddy Hook 接入

用 CodeBuddy 的 Hooks 在会话与工具调用节点自动上报任务状态，替代「靠 Agent 自己记得调用 skill」的方式。

- Hook 脚本：`scripts/aipets-codebuddy-hook.py`
- 本机桥：`http://127.0.0.1:8766/notify`（端口与 token 从 `~/.aipets/config.json` 读取）
- CodeBuddy 文档：<https://www.codebuddy.ai/docs/zh/ide/Features/Hooks>

## 事件映射

| Hook 事件 | 上报 state | 说明 |
|---|---|---|
| `UserPromptSubmit` | `thinking` | 用户提交任务，标题取 prompt 前 60 字 |
| `PreToolUse` | `running` | 每次工具调用前都会上报 |
| `PostToolUse` | `running` / `error` | 工具正常完成报 running；检测到失败报 error |
| `Stop` | `success` | Agent 响应结束 |
| `SessionStart` / `SessionEnd` | `idle` | 会话开始/结束，清理宠物状态 |
| `PreCompact` | 不上报 | 上下文压缩与任务状态无关 |

同一 `session_id` 复用同一个 `taskId`；新的 `UserPromptSubmit` 会开启新任务。映射保存在 `~/.aipets/codebuddy_hooks_state.json`。

## 安装步骤

1. 把 `scripts/aipets-codebuddy-hook.py` 复制到本机固定位置，例如：
   - Windows：`C:\Users\<用户名>\.codebuddy\hooks\aipets_status.py`
   - macOS / Linux：`~/.codebuddy/hooks/aipets_status.py`
2. 编辑 CodeBuddy 配置文件（用户级 `~/.codebuddy/settings.json`，或项目级 `<workspace>/.codebuddy/settings.json`），把下面的 `hooks` 合并进去。
   - Windows 示例使用 `python`，macOS / Linux 把命令改成 `python3` 并换成绝对路径。
   - `timeout` 建议 5 秒；脚本内部 HTTP 超时为 1.5 秒，上报失败不会阻塞 Agent。
3. 重启 CodeBuddy（或新开会话）使 Hook 生效。
4. 确认本机桥已启动（扩展 popup 显示「已连接」），否则上报会被跳过或缓存。

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "python \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "python \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

如果 `settings.json` 中已有其他配置，只需追加 `hooks` 字段，不要覆盖原有 `enabledPlugins` 等内容。

## 验证

先确认桥可用：

```bash
curl -s http://127.0.0.1:8766/health
```

再用一个合成事件测试（ASCII 内容可避免终端编码问题）：

```bash
printf '%s' '{"hook_event_name":"UserPromptSubmit","session_id":"test-hook","prompt":"hello"}' | python3 /path/to/aipets-codebuddy-hook.py
```

脚本应输出 `{"continue": true}`，并可在 `~/.aipets/overlay-state.json` 看到 `"state":"thinking"`。随后发送 `Stop` 事件应变为 `success`，发送 `SessionEnd` 应变为 `idle`。

## 已知限制

- `Stop` 只能判断「响应结束」，无法区分任务完成和向用户提问，因此统一上报 `success`；需要提醒用户确认时应由 Agent 额外上报 `waiting`。
- 只上报工具名和任务标题摘要，不上报 prompt 全文或工具输出内容。
- Hook 上报失败只写 stderr，保证 Agent 流程不被阻塞。
- 多个 Hook 并行执行且顺序不保证；本脚本不依赖事件顺序。
