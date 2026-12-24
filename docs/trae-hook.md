# Trae Hook 接入

用 Trae 的 Hooks 在会话与工具调用节点自动上报任务状态，替代「靠 Agent 自己记得调用 skill」的方式。

- Hook 脚本：`scripts/aipets-trae-hook.py`
- 本机桥：`http://127.0.0.1:8766/notify`（端口与 token 从 `~/.aipets/config.json` 读取）
- Trae 文档：<https://docs.trae.cn/ide_hook-configuration-reference>

## 事件映射

| Hook 事件 | 上报 state | activity | 说明 |
|---|---|---|---|
| `SessionStart` | `idle` | `session` | 会话创建后、第一个对话前；任务标记为终态，等下一条 Prompt 开新任务 |
| `UserPromptSubmit` | `thinking` | `plan` | 用户提交任务，标题取 prompt 前 60 字 |
| `PreToolUse` | `running` | 按工具名 | 工具即将执行 |
| `PostToolUse` | `running` / `error` / `idle` | 按工具名；失败/取消为空 | 工具完成报 running；失败报 error；交互工具被拒绝报 idle |
| `Notification` | `waiting` / `success` / `idle` | `ask` / `review` / `done` | 见下方通知类型 |
| `Stop` | `success` / `idle` | `done` / 空 | 任务结束；若处于 `waiting`（用户在确认卡片上取消）则报 idle |

Trae 只提供这六类事件，没有 `SessionEnd`、`PreCompact`、`SubagentStop`，脚本收到其他事件名会直接忽略；也拿不到 `task / compact / bye` 子状态。工具名到 activity 的映射与 CodeBuddy 脚本相同（额外包含 Trae 的 `LS`→`read`、`RunCommand`→`command`）。

### Notification 类型

Trae 的 `Notification` 会直接给出 `notification_type`，这是它和 CodeBuddy 最大的差别：

| `notification_type` | 触发时机 | 上报 state | activity |
|---|---|---|---|
| `permission_prompt` | 工具调用「本可需要确认」时发送（权限弹窗、PreToolUse 返回 ask、带 `dangerouslyDisableSandbox` 等） | 忽略（见下方说明） | — |
| `ask_user_question` | 智能体需要用户补充信息（提问卡片） | `waiting` | `ask` |
| `document_review` | Plan / Spec 工作流的文档审阅 | `waiting` | `review` |
| `browser_interaction` | 浏览器交互等待 | `waiting` | `review` |
| `idle_prompt` | 智能体已完成当前任务 | `success`（仅当任务未处于终态） | `done` |

`permission_prompt` 不报 `waiting`：本机实测 Trae 会对 `dangerouslyDisableSandbox` 之类的 RunCommand 发这条通知（message 为 `Tool execution requires confirmation`），但批准由权限规则直接完成，命令在通知发出的那一刻就开始执行——`winget search` 那次 `PostToolUse` 与通知时刻恰好相差 120.012 秒，等于命令 timeout，中间没有任何点击等待。按 `waiting` 处理会让宠物在无交互时误报待确认。真正会阻塞等待用户的是 `ask_user_question` / `document_review` / `browser_interaction` 三类。

注意 `idle_prompt` 的语义和 CodeBuddy **相反**：CodeBuddy 里它表示「这轮早结束了、你一直没输入」，报 `waiting` 会让宠物自己跳到待确认；Trae 里它表示「智能体已完成当前任务」，所以映射为 `success`，作为 `Stop` 的补充（两者谁先到都只算一次）。

### 用户确认场景

CodeBuddy 的确认卡片弹出时不发任何 Hook，只能由本机桥盯会话转录来判断「卡片已出现」。Trae 不需要这套兜底：

- 提问/审阅/浏览器交互的等待由 `Notification` 的 `ask_user_question` / `document_review` / `browser_interaction` 上报，不需要 `transcript_path`（Trae 的 stdin 里也没有这个字段）；
- 用户点完确认后，工具开始执行并触发 `PostToolUse`，状态随之回到 `running`；
- 用户在卡片上取消、直接 `Stop` 时，脚本看到上一状态是 `waiting`，会报 `idle` 而不是 `success`，避免把「取消」显示成「完成」；
- 权限确认弹窗若真的阻塞等待，不会单独显示 `waiting`（因为 `permission_prompt` 也用于自动批准的调用，无法区分），宠物会保持在 `running`。

`Notification` 是异步事件，和 `PreToolUse` 的先后顺序不保证；如果通知先到，可能出现短暂的 `waiting → running` 回跳，属于正常现象。

首次收到真实 `Notification` 时，脚本会把原始字段写入 `~/.aipets/trae_notification_raw.json`。需要重新抓取时设置环境变量 `AIPETS_HOOK_DEBUG=1`。

同一 `session_id` 复用同一个 `taskId`；新的 `UserPromptSubmit` 会开启新任务。映射按会话保存在 `~/.aipets/trae_hooks_state/<session>.json`，每个 Hook 只写自己的会话文件。

## 排查「宠物没变」

每次上报都会追加一行到 `~/.aipets/trae_hook.log`（超过 256 KB 自动截半，设置 `AIPETS_HOOK_LOG=0` 可关闭）：

```bash
tail -20 ~/.aipets/trae_hook.log
```

```
2026-12-09 10:39:09 event=UserPromptSubmit tool=- state=thinking run_ms=35 msg=开始分析：重构登录模块
2026-12-09 10:39:10 event=PreToolUse tool=Edit state=running run_ms=35 msg=调用工具 Edit
2026-12-09 10:39:10 event=Notification tool=- state=waiting run_ms=60 msg=用哪个数据库？
2026-12-09 10:39:11 event=Stop tool=- state=idle run_ms=50 msg=已取消或结束
```

`run_ms` 是脚本自身耗时（正常几十毫秒）。它很大说明是脚本内部慢（磁盘/网络）；它很小但工具调用仍然卡顿，说明耗时在解释器启动上，确认命令用的是 `python -S`。

还可以直接看 Trae 自己的 Hook 日志：**设置 > Hooks > 运行方式 > 运行日志 > 查看日志**，会在输出面板打开 `Agent Hooks` 类型日志；日志随 Trae 退出清空。

如果两边都有日志但宠物没变，则问题在显示链路：看 `~/.aipets/overlay-state.json` 的 `ts` 是否在变，以及本机桥是否已连接（扩展 popup 显示「已连接」）。

## 容错约定

Hook 是旁路观察者，任何失败都不应该打断 Agent。Trae 对退出码的判定规则：

- **退出码 0**：正常退出，stdout 按事件类型解析为 JSON 或纯文本；
- **退出码 2**：阻断性错误，stderr 会作为错误信息进入模型上下文（`PreToolUse` 等价于 `permissionDecision: deny`，`Stop` 等价于 `decision: block`）；
- **其他退出码**：非阻断性错误，stdout / stderr 都被忽略；
- `Notification` 事件忽略 stdout，任意退出码都不改变执行流程。

所以脚本做了三层兜底：

1. **输出恒定**：任何异常（含 `BaseException`）都只让流程落到最后的 `{"continue": true}`，绝不输出 `continue:false` / `decision:block`，也绝不返回退出码 2。
2. **硬超时**：`DEADLINE_SECONDS = 3` 的守护线程，到点无论卡在 stdin、socket 还是磁盘，都打印放行并 `exit(0)`；配置里的 `timeout` 留 10 秒足够。
3. **不写 stderr**：所有诊断只落 `~/.aipets/trae_hook.log`（`note=...` 行），因为退出码 2 时 stderr 会被塞进上下文；需要实时看时才设 `AIPETS_HOOK_DEBUG=1`。

两个性能取舍沿用 CodeBuddy 版本：上报用 `socket` 直连而不是 `urllib`（后者会初始化 ssl 和 Windows 证书库），启动用 `python -S` 跳过 site 初始化——本机实测解释器启动从 0.85~2.3 秒降到 0.15~0.2 秒。

状态文件按会话拆成 `~/.aipets/trae_hooks_state/<session>.json`，并发 Hook 各写各的文件；临时文件用「PID + 随机数」命名并在 Windows 文件占用时重试 3 次，避免共用 `.tmp` 导致 `WinError 32/5`；超过 200 个会话时按修改时间淘汰最旧的，TTL 为 7 天。

## 安装步骤

最省事的方式：在 Trae 的集成终端（或任意系统终端）里执行

```bash
python -S "E:/www/aipets-chrome/scripts/aipets-trae-hook.py" --install
```

脚本会把自己复制到 `~/.trae-cn/hooks/aipets_trae_status.py`，并把六个事件合并进 `~/.trae-cn/hooks.json`（已有其他 Hook 会保留，重复执行不会重复添加）。之后仍需在 **设置 > Hooks** 里把运行方式改成「本地自动运行」并确认开关已启用。

需要手动安装时按下面步骤：

1. 把 `scripts/aipets-trae-hook.py` 复制到本机固定位置，例如：
   - Windows：`C:\Users\<用户名>\.trae-cn\hooks\aipets_trae_status.py`
   - macOS / Linux：`~/.trae-cn/hooks/aipets_trae_status.py`
2. 打开 **设置 > Hooks**，在「配置」里选择 **全局** 或 **项目**，点击「创建」并在安全提示里点「启用」，Trae 会生成并启用 `hooks.json`：
   - 全局（中国版）：Windows `%userprofile%/.trae-cn/hooks.json`，macOS / Linux `~/.trae-cn/hooks.json`
   - 全局（国际版）：`~/.trae/hooks.json`
   - 项目：`<workspace>/.trae/hooks.json`（需先信任该目录）
3. 把下面的 `hooks` 合并进 `hooks.json`，保留已有的 `version` 等内容：
   - Windows 示例使用 `python -S`，macOS / Linux 把命令改成 `python3 -S` 并换成绝对路径。
   - 必须带 `-S`：Windows 上 `site` 初始化会让解释器启动慢 4~10 倍，是工具调用被 Hook 拖慢的主因。
   - `timeout` 设为 10 秒；脚本内部 3 秒硬超时、socket 上报超时 1 秒，卡住也会兜底放行。
4. 在 **设置 > Hooks > 运行方式** 里选择 **本地自动运行**：沙箱运行会限制对 `~/.aipets` 的写入和对 `127.0.0.1` 的连接，上报会静默失败。
5. 确认 Hook 开关处于启用状态，然后新开会话（Hook 命令在会话启动时加载）。
6. 确认本机桥已启动（扩展 popup 显示「已连接」），否则上报会被跳过或缓存。

```json
{
  "version": 1,
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python -S \"C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py\"",
            "timeout": 10
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python -S \"C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py\"",
            "timeout": 10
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
            "command": "python -S \"C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py\"",
            "timeout": 10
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
            "command": "python -S \"C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py\"",
            "timeout": 10
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python -S \"C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py\"",
            "timeout": 10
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
            "command": "python -S \"C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

`matcher` 支持正则（如 `Edit|Write`、`mcp.*`），配置为 `*`、空字符串或省略时匹配全部；它只对 `PreToolUse`、`PostToolUse`、`Notification` 生效。

## 验证

先确认桥可用：

```bash
curl -s http://127.0.0.1:8766/health
```

Windows 默认 Shell 是 PowerShell，直接管道一个合成事件（ASCII 内容可避免终端编码问题）：

```powershell
'{"hook_event_name":"UserPromptSubmit","session_id":"test-hook","prompt":"hello"}' | python -S "C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py"
```

脚本应输出 `{"continue": true}`，并可在 `~/.aipets/overlay-state.json` 看到 `"state":"thinking"`、`"label":"Trae"`。

再验证其余映射（每条都只应输出 `{"continue": true}`）：

```powershell
'{"hook_event_name":"PreToolUse","session_id":"test-hook","tool_name":"RunCommand"}' | python -S "C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py"
'{"hook_event_name":"Notification","session_id":"test-hook","notification_type":"ask_user_question","message":"which database?"}' | python -S "C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py"
'{"hook_event_name":"Stop","session_id":"test-hook"}' | python -S "C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py"
```

预期依次为 `running`、`waiting`、`success`。首次执行 `Notification` 还会生成 `~/.aipets/trae_notification_raw.json`，即真实输入字段结构。

验证会话开始与失败上报：

```powershell
'{"hook_event_name":"SessionStart","session_id":"test-hook-2","source":"startup"}' | python -S "C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py"
'{"hook_event_name":"PostToolUse","session_id":"test-hook-2","tool_name":"RunCommand","tool_response":{"is_error":true,"error":"exit 1"}}' | python -S "C:/Users/<用户名>/.trae-cn/hooks/aipets_trae_status.py"
```

预期为 `idle`、`error`。最后在 Trae 里正常发一条消息，确认 Hook 真的被调用（对照 `~/.aipets/trae_hook.log` 新增的行）。

## 与 CodeBuddy 接入的差异

| 项 | CodeBuddy | Trae |
|---|---|---|
| 配置文件 | `~/.codebuddy/settings.json` 或项目 `.codebuddy/settings.json` | `%userprofile%/.trae-cn/hooks.json` 或项目 `.trae/hooks.json` |
| 配置结构 | 直接放 `hooks` 字段 | 顶层 `{"version": 1, "hooks": {...}}` |
| 卡片等待 | `PreToolUse` 要等点击后才补发，靠本机桥盯转录 | `Notification` 直接给出 `ask_user_question` / `document_review` / `browser_interaction` 等类型；`permission_prompt` 多为自动批准，不报等待 |
| `transcript_path` | stdin 中有，用于盯转录 | stdin 中只有 `session_id` / `cwd` / `hook_event_name` / `workspace_roots` |
| `idle_prompt` | 空闲无输入，忽略 | 智能体已完成任务，报 `success` |
| `SessionEnd` / `PreCompact` | 支持 | 不提供 |
| 退出码 | 非 0 视为阻止（可被 stdout 覆盖） | `2` 为阻断错误，其他非 0 非阻断 |

## 已知限制

- `PreToolUse` / `PostToolUse` 的 `tool_response` 结构未在 Trae 文档中展开，失败判断依赖 `is_error` / `error` / `success` / `exit_code` 字段和文本关键字（`Error:`、`Traceback` 等），版本升级后可能需要调整。
- `AskUserQuestion` 的「用户拒绝」判断依赖返回文本中的 `declined to answer` / `user rejected` 等关键词。
- `Notification` 与 `PreToolUse` 并行/异步，先后顺序不保证，极端情况下状态会短暂跳变，脚本本身不依赖顺序。
- 只上报工具名、任务标题和 Notification 消息摘要，不上报 prompt 全文或工具输出内容。
- Hook 上报失败只写日志文件，Agent 流程不受影响；临时关闭上报可把 `AIPETS_HOOK_LOG=0` 写进环境变量，或整段删掉 `hooks`。
- 唯一无法兜底的情况是 Hook 命令根本起不来（比如 `python` 被卸载或路径写错）：Trae 拿到非 0 退出码，其中 `2` 会被当成阻断错误。改配置或换机器后先用「验证」里的命令跑一遍再重启。
- Hook 的运行方式必须是「本地自动运行」，沙箱模式下写状态文件、连本机桥都会失败。沙箱里虽然仍能上报（`running` / `thinking` / `waiting`），但状态文件写不进去，`Stop` 和 `idle_prompt` 会按「无历史状态」直接收尾为 `success`（不会卡在 `running`），任务标题也会退化为默认值；要看 `trae_hook.log` 和精确的「取消 → idle」判断，仍需切到本地自动运行。
