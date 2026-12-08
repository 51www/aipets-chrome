# CodeBuddy Hook 接入

用 CodeBuddy 的 Hooks 在会话与工具调用节点自动上报任务状态，替代「靠 Agent 自己记得调用 skill」的方式。

- Hook 脚本：`scripts/aipets-codebuddy-hook.py`
- 本机桥：`http://127.0.0.1:8766/notify`（端口与 token 从 `~/.aipets/config.json` 读取）
- CodeBuddy 文档：<https://www.codebuddy.ai/docs/zh/ide/Features/Hooks>

## 事件映射

| Hook 事件 | 上报 state | 说明 |
|---|---|---|
| `UserPromptSubmit` | `thinking` | 用户提交任务，标题取 prompt 前 60 字 |
| `PreToolUse` | `running` / `waiting` | 普通工具报 running；`AskUserQuestion`、`ExitPlanMode` 等交互工具报 waiting |
| `PostToolUse` | `running` / `error` / `idle` / `waiting` | 工具完成报 running；失败报 error；用户拒绝回答/拒绝计划报 idle；交互工具 2 秒内返回（问题卡片还在等用户点）继续报 waiting |
| `Notification` | `waiting` | `permission_prompt`、`idle_prompt`、`elicitation_dialog` 报等待；`auth_success` 忽略 |
| `Stop` | `success` | Agent 正常结束；若任务已处于 error/idle 等终态则不覆盖 |
| `SessionStart` / `SessionEnd` | `idle` | 会话开始/结束，清理宠物状态 |
| `PreCompact` | 不上报 | 上下文压缩与任务状态无关 |

### 用户确认场景

CodeBuddy 没有「用户点击确认」的独立回调，但这两个来源可以覆盖：

- `Notification`：权限弹窗（`permission_prompt`，消息形如 `needs your permission to use <tool>`）、空闲等待输入（`idle_prompt`，约 60 秒无操作）、elicitation 弹窗（`elicitation_dialog`）都会触发。
- 交互工具：`AskUserQuestion` 弹出问题前、`ExitPlanMode` 弹出计划确认前，`PreToolUse` 会触发，上报 `waiting`；用户回答或批准后 `PostToolUse` 回到 `running`，拒绝则报 `idle`。

`waiting` 是「粘住」的：进入后一直保持到下一个明确的进展事件（用户提交消息、开始调用普通工具、任务结束），不会被瞬间覆盖。原因是交互工具常常「秒回」——问题卡片刚交给界面就触发 `PostToolUse`，如果此时立刻回落 `running`，等待状态存在不到 1 秒，肉眼看不出。因此脚本对交互工具的 `PostToolUse` 做 2 秒判定：

- 距 `PreToolUse` 不足 2 秒 → 视为卡片仍在等用户点击，继续报 `waiting`；
- 超过 2 秒 → 说明用户确实已经操作过，报 `running`。

首次收到真实 `Notification` 时，脚本会把原始字段写入 `~/.aipets/codebuddy_notification_raw.json`（`session` 对象会被省略）。需要重新抓取时设置环境变量 `AIPETS_HOOK_DEBUG=1`。

同一 `session_id` 复用同一个 `taskId`；新的 `UserPromptSubmit` 会开启新任务。映射保存在 `~/.aipets/codebuddy_hooks_state.json`。

## 排查「宠物没变」

每次上报都会追加一行到 `~/.aipets/codebuddy_hook.log`（超过 256 KB 自动截半，设置 `AIPETS_HOOK_LOG=0` 可关闭）：

```bash
tail -20 ~/.aipets/codebuddy_hook.log
```

```
2026-12-08 18:02:22 event=PreToolUse tool=AskUserQuestion state=waiting msg=等待你确认：AskUserQuestion
2026-12-08 18:02:35 event=PostToolUse tool=ExitPlanMode state=running msg=已收到确认，继续执行
```

对照两条：日志有 `state=waiting` 而宠物没变，问题在显示链路，检查 `~/.aipets/overlay-state.json` 的 `ts` 是否在变、本机桥日志 `~/.aipets/bridge.log` 有无「写入悬浮宠物状态失败」；日志里压根没有 waiting，问题在上报链路，先确认 CodeBuddy 那边确实弹出了确认框（部分权限档位会自动放行，不产生弹窗）。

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
    "Notification": [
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

验证等待确认的映射：

```bash
printf '%s' '{"hook_event_name":"Notification","session_id":"test-hook","notification_type":"permission_prompt","message":"needs your permission to use execute_command"}' | python3 /path/to/aipets-codebuddy-hook.py
```

宠物应变为 `waiting`；首次执行还会生成 `~/.aipets/codebuddy_notification_raw.json`，即真实 Hook 输入字段结构。交互工具可用 `PreToolUse` + `"tool_name":"AskUserQuestion"` 测试 `waiting`：紧跟在其后的 `PostToolUse`（间隔 2 秒内）会继续保持 `waiting`，等 2 秒以上再发同一个 `PostToolUse` 才会回到 `running`。

## 已知限制

- `Stop` 只能判断「响应结束」。如果确认弹窗已由 `Notification` / `AskUserQuestion` / `ExitPlanMode` 上报过 `waiting`，后续 `Stop` 不会覆盖；但自定义确认方式仍需 Agent 额外上报 `waiting`。
- 交互工具「秒回」判定依赖 2 秒阈值：用户若在 2 秒内就点掉了卡片，宠物会在下一个事件到来前多显示一会儿 `waiting`，属于宁多勿漏的取舍。
- `PostToolUse` 的拒绝判断依赖返回文本中的 `declined to answer` / `user rejected` 等关键词，不同 CodeBuddy 版本可能要调整。
- 只上报工具名、任务标题和 Notification 消息摘要，不上报 prompt 全文或工具输出内容。
- Hook 上报失败只写 stderr，保证 Agent 流程不被阻塞。
- 多个 Hook 并行执行且顺序不保证；本脚本不依赖事件顺序。
- `Notification` 的真实字段首次出现时会写入 `~/.aipets/codebuddy_notification_raw.json`；若想重新捕获，设置 `AIPETS_HOOK_DEBUG=1`。
