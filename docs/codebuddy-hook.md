# CodeBuddy Hook 接入

用 CodeBuddy 的 Hooks 在会话与工具调用节点自动上报任务状态，替代「靠 Agent 自己记得调用 skill」的方式。

- Hook 脚本：`scripts/aipets-codebuddy-hook.py`
- 本机桥：`http://127.0.0.1:8766/notify`（端口与 token 从 `~/.aipets/config.json` 读取）
- CodeBuddy 文档：<https://www.codebuddy.ai/docs/zh/ide/Features/Hooks>

## 事件映射

上报体除 `state` 外还会带可选的 `activity` 子状态（宠物据此换姿态/道具，历史记录里显示成「执行中 · 读文件」这类标签）；不在白名单里的值会被本机桥丢弃。

| Hook 事件 | 上报 state | activity | 说明 |
|---|---|---|---|
| `SessionStart` | `idle` | `session` | 会话开始，宠物挥手迎接 |
| `UserPromptSubmit` | `thinking` | `plan` | 用户提交任务，标题取 prompt 前 60 字 |
| `PreToolUse` | `running` | 按工具名 | 工具即将执行；注意交互卡片点击确认后 CodeBuddy 才补发这个事件，不能拿它当「等用户点击」信号 |
| `PostToolUse` | `running` / `error` / `idle` | 按工具名；失败/取消为空 | 工具完成报 running；失败报 error；用户拒绝回答/拒绝计划报 idle |
| `Notification` | `waiting` | `permission` / `ask` | `permission_prompt`→`permission`，`elicitation_dialog`→`ask`；`idle_prompt`（只是空闲无输入）、`auth_success` 忽略 |
| `SubagentStop` | 不变 | `task` | 子代理（Agent 工具）结束，只闪一下「子任务完成」，不改主状态 |
| `PreCompact` | 压缩前的 thinking/running | `compact` | 上下文压缩期间临时演「整理行囊」，并记住压缩前的 state/activity |
| `PostCompact` | 恢复压缩前状态 | 恢复压缩前 activity | 上下文压缩完成 |
| `Stop` | `success` | `done` | Agent 正常结束；若任务已处于 error/idle 等终态则不覆盖 |
| `SessionEnd` | `idle` | `bye` | 会话结束，宠物道别 |

工具名到 activity 的映射：`Read/LS/Glob/Grep/NotebookRead/ListDir`→`read`，`Edit/Write/MultiEdit/NotebookEdit/StrReplace`→`write`，`Bash/RunCommand/Terminal/ExecuteCommand`→`command`，`WebSearch/WebFetch`→`web`，`Task/Agent`→`subagent`，`mcp__*`→`mcp`，`AskUserQuestion/ask_followup_question/ExitPlanMode`→`ask`，其它工具为空（保持普通 running）。

### 用户确认场景

CodeBuddy 的确认卡片（`AskUserQuestion` 问题卡、`ExitPlanMode` 计划确认）**弹出时一个 Hook 都不发**，`PreToolUse` 要等用户点完才补发（实测卡片 09:25:51 出现、点击 09:26:06 才收到 Hook）。所以只靠 Hook 会出现「点完才变待确认」：

- 卡片等待由本机桥负责：Hook 每次上报都会带上 `transcript_path`，桥打开该会话转录（`~/.codebuddy/projects/<项目>/<会话>.jsonl`）并增量读取，
  - 出现 `{"type":"function_call","name":"AskUserQuestion"|"ExitPlanMode"|"ask_followup_question","callId":...}` → 立刻报 `waiting`（卡片一出现就变）；
  - 出现同一 `callId` 的 `{"type":"function_call_result",...}` → 报 `running`（用户已点完）。
- `Notification` 仍然保留：权限弹窗（`permission_prompt`）、elicitation 弹窗（`elicitation_dialog`）会报 `waiting`；`idle_prompt` 不报——它表示「这轮早结束了、你一直没输入」，没有任何按钮要按，报 `waiting` 会导致宠物在无人操作时自己跳到「需要确认」。`auth_success` 也忽略。

首次收到真实 `Notification` 时，脚本会把原始字段写入 `~/.aipets/codebuddy_notification_raw.json`（`session` 对象会被省略）。需要重新抓取时设置环境变量 `AIPETS_HOOK_DEBUG=1`。

同一 `session_id` 复用同一个 `taskId`；新的 `UserPromptSubmit` 会开启新任务。映射按会话保存在 `~/.aipets/codebuddy_hooks_state/<session>.json`，每个 Hook 只写自己的会话文件；旧的整表文件 `~/.aipets/codebuddy_hooks_state.json` 只兼容读取，不再写入。

## 排查「宠物没变」

每次上报都会追加一行到 `~/.aipets/codebuddy_hook.log`（超过 256 KB 自动截半，设置 `AIPETS_HOOK_LOG=0` 可关闭）：

```bash
tail -20 ~/.aipets/codebuddy_hook.log
```

```
2026-12-09 09:25:44 event=PostToolUse tool=Bash state=running activity=command run_ms=4 msg=工具 Bash 已完成
2026-12-09 09:26:06 event=PreToolUse tool=AskUserQuestion state=running activity=ask run_ms=6 msg=调用工具 AskUserQuestion
```

`run_ms` 是脚本自身耗时（正常十几毫秒）。它很大说明是脚本内部慢（磁盘/网络）；它很小但工具调用仍然卡顿，说明耗时在解释器启动上，改用 `python -S` 启动即可。

确认卡片相关的两行在本机桥日志里（`~/.aipets/bridge.log`）：

```
[2026-12-09T01:25:36.577Z] 开始监视会话转录：C:\Users\EDY\.codebuddy\projects\...\4a960a5b....jsonl
[2026-12-09T01:25:51.507Z] 确认卡片已弹出：AskUserQuestion
[2026-12-09T01:26:07.694Z] 确认卡片已处理：AskUserQuestion
```

对照时间：只有「已弹出」这条早于点击（`PreToolUse`）才算正常。没有「开始监视会话转录」说明 Hook 没带 `transcript_path` 或桥是旧版本；没有「确认卡片已弹出」说明转录里没找到交互工具调用，检查工具名是否变了。有日志而宠物没变，则问题在显示链路，看 `~/.aipets/overlay-state.json` 的 `ts` 是否在变。

## 容错约定

Hook 是旁路观察者，任何失败都不应该打断 Agent。CodeBuddy 的判定规则（源码 `hookExecutor` / `parseHookOutput`）：

- **退出码非 0 会被当成「阻止操作」**（`allowed = exitCode === 0`），但 stdout 里的 `{"continue": true}` 会覆盖它；
- **超时或被 kill 直接判为阻止**，连 stdout 都不看。

所以脚本做了三层兜底：

1. **输出恒定**：任何异常（含 `BaseException`）都只让流程落到最后的 `{"continue": true}`，绝不输出 `continue:false` / `decision:block`。
2. **硬超时**：`DEADLINE_SECONDS = 3` 的守护线程，到点无论卡在 stdin、socket 还是磁盘，都打印放行并 `exit(0)`（仍低于 CodeBuddy 的 5 秒超时）。实测 stdin 永不关闭时能按时退出、退出码 0、输出 `{"continue": true}`。
3. **不写 stderr**：所有诊断只落 `~/.aipets/codebuddy_hook.log`（`note=...` 行），因为 stderr 会被 CodeBuddy 当成消息塞进上下文；需要实时看时才设 `AIPETS_HOOK_DEBUG=1`。

另外两个性能取舍：上报用 `socket` 直连而不是 `urllib`（后者会初始化 ssl 和 Windows 证书库），启动用 `python -S` 跳过 site 初始化——本机实测解释器启动从 0.85~2.3 秒降到 0.15~0.2 秒，这是之前出现「Hook timed out after 5000ms」拦掉工具调用的根因。

状态文件按会话拆成 `~/.aipets/codebuddy_hooks_state/<session>.json`，并发 Hook 各写各的文件，不会因多个进程拿旧整表覆盖而丢映射。临时文件用「PID + 随机数」命名并在 Windows 文件占用时重试 3 次，避免共用 `.tmp` 导致 `WinError 32/5`；超过 200 个会话时按修改时间淘汰最旧的，TTL 为 7 天。旧的单文件仍会被读取兼容，但不再写入。硬超时保持 3 秒，远低于 CodeBuddy 的 5 秒。

## 安装步骤

1. 把 `scripts/aipets-codebuddy-hook.py` 复制到本机固定位置，例如：
   - Windows：`C:\Users\<用户名>\.codebuddy\hooks\aipets_status.py`
   - macOS / Linux：`~/.codebuddy/hooks/aipets_status.py`
2. 编辑 CodeBuddy 配置文件（用户级 `~/.codebuddy/settings.json`，或项目级 `<workspace>/.codebuddy/settings.json`），把下面的 `hooks` 合并进去。
   - Windows 示例使用 `python -S`，macOS / Linux 把命令改成 `python3 -S` 并换成绝对路径。
   - 必须带 `-S`：Windows 上 `site` 初始化会让解释器启动慢 4~10 倍，是国内机器上「Hook timed out after 5000ms」拦掉工具调用的主因。
   - `timeout` 建议 5 秒；脚本内部 3 秒硬超时、socket 上报超时 1 秒，即使卡住也会被兜底放行。
3. 重启 CodeBuddy（或新开会话）使 Hook 生效（Hook 命令在会话启动时加载，改完必须重开会话）。
   - 新增 `SubagentStop` / `PreCompact` / `PostCompact` 后，CodeBuddy 可能会在 `/hooks` 面板里把它们列为未审核项，需要确认放行一次；若当前 CLI 版本还不支持某些事件，脚本会自动忽略，不影响其它事件。
4. 确认本机桥已启动（扩展 popup 显示「已连接」），否则上报会被跳过或缓存。

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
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
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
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
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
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
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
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
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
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
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "matcher": "manual|auto",
        "hooks": [
          {
            "type": "command",
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
            "timeout": 5
          }
        ]
      }
    ],
    "PostCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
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
            "command": "python -S \"C:/Users/<用户名>/.codebuddy/hooks/aipets_status.py\"",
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

宠物应变为 `waiting`；首次执行还会生成 `~/.aipets/codebuddy_notification_raw.json`，即真实 Hook 输入字段结构。交互卡片这条链路不靠 Hook 合成事件验证，直接看本机桥日志：卡片弹出时应先出现「确认卡片已弹出」，点击后才出现「确认卡片已处理」。

## 已知限制

- `Stop` 只能判断「响应结束」。如果确认弹窗已由 `Notification` 或转录监视上报过 `waiting`，后续 `Stop` 不会覆盖；但自定义确认方式仍需 Agent 额外上报 `waiting`。
- 转录监视依赖 CodeBuddy 会话文件的字段（`type` / `name` / `callId`），版本升级若改结构需同步调整 `bridge/bridge.js` 的 `handleTranscriptLine`；另外桥必须处于运行状态（扩展连接着），否则卡片等待不会触发。
- `PostToolUse` 的拒绝判断依赖返回文本中的 `declined to answer` / `user rejected` 等关键词，不同 CodeBuddy 版本可能要调整。
- 只上报工具名、任务标题和 Notification 消息摘要，不上报 prompt 全文或工具输出内容。
- Hook 上报失败只写日志文件，Agent 流程不受影响；临时关闭上报可把 `AIPETS_HOOK_LOG=0` 写进配置的环境变量，或整段删掉 `hooks`。
- 唯一无法兜底的情况是 Hook 命令根本起不来（比如 `python` 被卸载或路径写错）：CodeBuddy 拿不到 `{"continue": true}`，会把非零退出当成「阻止操作」。改配置或换机器后先用下面的命令验证一遍再重启。
- 多个 Hook 并行执行且顺序不保证；本脚本不依赖事件顺序。
- `Notification` 的真实字段首次出现时会写入 `~/.aipets/codebuddy_notification_raw.json`；若想重新捕获，设置 `AIPETS_HOOK_DEBUG=1`。
