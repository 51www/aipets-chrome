# MCode (MiniMax Code) Hook 接入

用 MCode 的 Hooks 在会话与工具调用节点自动上报任务状态，替代「靠 Agent 自己记得调用 skill」的方式。

- Hook 脚本：`scripts/aipets-mcode-hook.py`
- 安装位置：`<MCode 数据目录>/hooks/aipets_mcode_status.py`
- Hook 配置：`<MCode 数据目录>/hooks.json`（用户级）或 `<项目根>/.minimax/hooks.json`（项目级）
- Hook 自己的状态与日志：`<MCode 数据目录>/v2/hook-data/user/`
- 本机桥：`http://127.0.0.1:8766/notify`（端口与 token 从 `~/.aipets/config.json` 读）
- MCode 数据目录：Windows / macOS / Linux 都是 `~/.minimax`，可用环境变量 `MINIMAX_DATA_DIR` 覆盖

## MCode 的 Hook 机制（脚本必须照着写）

这几条是 MCode 运行时（`@minimax-ai/code`）的真实行为，和 Trae / CodeBuddy 差别不小，直接决定了脚本形态：

| 机制 | 行为 | 脚本怎么应对 |
|---|---|---|
| stdout | 纯文本会被当成**给 Agent 的补充上下文**（`UserPromptSubmit`、`SessionStart` 最明显）；结构化 JSON 只用于权限决策一类的结论 | **一个字都不打印**，只做旁路上报 |
| 退出码 | `0` 放行；`2` 阻断（`PreToolUse` 等价于拒绝这次工具调用，`Stop` 等价于让 Agent 继续一轮）；其它非 0 = 当作没跑过 | **恒返回 0**，绝不返回 2 |
| stderr | 只有退出码 2 时才会进入 Agent 上下文 | **恒为空**，诊断只写日志文件 |
| 超时 | 同一事件的多个 Hook 共用 15 秒，`SessionEnd` 只有 3 秒；单个处理器 1~10 秒 | 内部 2.5 秒硬超时兜底，配置 `timeout: 10` |
| 环境变量 | 只透传白名单（`PATH` / `HOME` / `USERPROFILE` / `TEMP` / `SystemRoot` …），**没有 `AIPETS_*`** | token 与端口一律从 `~/.aipets/config.json` 读 |
| 命令执行 | Windows 走 `cmd.exe`（`shell: true`），macOS / Linux 走 `/bin/sh`；win32 下 `commandWindows` 优先于 `command` | 两个字段都写，路径统一用正斜杠 |
| 变更生效 | 下一轮对话开始，不是当前这一轮 | 装完重开一轮即可验证 |

## 事件映射

MCode 有 11 个 Hook 事件，本脚本只注册与任务状态相关的 7 个：

| Hook 事件 | 上报 state | 说明 |
|---|---|---|
| `SessionStart` | `idle` | 会话开始，任务标记为终态，等下一条 Prompt 开新任务 |
| `UserPromptSubmit` | `thinking` | 用户提交任务，标题取 prompt 前 60 字 |
| `PreToolUse` | `running` / `waiting` | 工具即将执行；提问类工具（`ask_user`）等用户回答，先切待确认 |
| `PermissionRequest` | `waiting` | 工具在等权限决定 |
| `PostToolUse` | `running` / `error` / `idle` | 工具完成报 running；失败报 error；提问被取消报 idle |
| `Stop` | `success` / `idle` | 任务结束；若上一状态是 `waiting`（用户关掉了卡片）则报 idle |
| `SessionEnd` | `idle` | 会话结束，清理宠物状态 |

不注册的事件：`SubagentStart` / `SubagentStop`（子 Agent 不该改主任务状态）、`PreCompact` / `PostCompact`（上下文压缩与任务状态无关）。

### 与其它客户端最大的差别：PermissionRequest

MCode 有独立的 `PermissionRequest` 事件，工具等权限决定时直接触发，**不需要像 CodeBuddy 那样去盯会话转录猜「卡片弹出来了」**：

- 工具要权限 → `PermissionRequest` → 报 `waiting`；
- 用户点确认 → 工具开始执行 → `PreToolUse` → 报 `running`；
- 用户拒绝 → 工具不执行，直接 `Stop` → 因为上一状态是 `waiting`，报 `idle` 而不是 `success`，避免把「取消」显示成「完成」。

### 提问卡片（`ask_user`）

MCode 的提问工具是 `ask_user`，调用后必须等用户回答：

- `PreToolUse`（`tool_name=ask_user`）→ 报 `waiting`；
- `PostToolUse` → 报 `running`（用户已回答），或在返回里出现「用户取消 / declined / cancelled」时报 `idle`。

## 任务与状态文件

- 同一 `session_id` 复用同一个 `taskId`；新的 `UserPromptSubmit` 会开启新任务，`taskId` 跟着 MCode 的 `prompt_id` 走（没有 `prompt_id` 时退回时间戳 + 随机串）。
- 映射按会话存在 `aipets-state/<session>.json`，每个 Hook 只写自己的会话文件，并发不会互相覆盖。
- 超过 200 个会话时按修改时间淘汰最旧的，TTL 7 天。

## 排查「宠物没变」

每次上报都会追加一行到 `<MCode 数据目录>/v2/hook-data/user/aipets-hook.log`：

```text
2026-12-10 10:17:57 event=PreToolUse tool=bash state=running run_ms=3 task=mcode-p-1 msg=调用工具 bash
2026-12-10 10:17:57 event=PermissionRequest tool=bash state=waiting run_ms=9 task=mcode-p-1 msg=等待你确认：bash
2026-12-10 10:17:58 event=PostToolUse tool=ask_user state=idle run_ms=4 task=mcode-p-2 msg=已取消：ask_user
```

`run_ms` 是脚本自身耗时（正常几毫秒）。它很大说明脚本内部慢（磁盘/网络）；它很小但工具调用仍然卡顿，说明耗时在解释器启动上，确认命令用的是 `python -S`。

日志里还有两类 `note=` 行：桥返回异常（token 不对会返回 401）、上报失败（桥没启动）。两类都不会打断 Agent。

显示链路排查：看 `~/.aipets/overlay-state.json` 的 `ts` 是否在变、`label` 是不是 `MCode`；本机桥日志在 `~/.aipets/bridge.log`；扩展 popup 要显示「已连接」。

## 安装

最省事的方式：

```bash
python -S "E:/www/aipets-chrome/scripts/aipets-mcode-hook.py" --install
```

脚本会把自己复制到 `<MCode 数据目录>/hooks/aipets_mcode_status.py`，并把 7 个事件合并进 `<MCode 数据目录>/hooks.json`（已有其它 Hook 会保留，重复执行不会重复添加，用户级文件的顶层 `enabled` 会被置为 true）。移除用 `--uninstall`。

手动安装：

1. 把 `scripts/aipets-mcode-hook.py` 复制到 `<MCode 数据目录>/hooks/aipets_mcode_status.py`；
2. 把下面的 `hooks` 合并进 `<MCode 数据目录>/hooks.json`（用户级）或 `<项目根>/.minimax/hooks.json`（项目级），保留已有的 `version` 等内容；
3. 在 **设置 > 钩子** 里确认全局开关已启用；项目级还要在 **设置 > 钩子 > 项目** 里单独打开；
4. 新开一轮对话（Hook 从下一轮开始生效）。

`command` 用 macOS / Linux 的写法，`commandWindows` 是 Windows 专用；win32 下运行时只认 `commandWindows`。`python` 换成机器上真实的解释器路径更稳。

```json
{
  "enabled": true,
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "name": "aipets 状态上报",
            "command": "python3 -S \"/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "commandWindows": "python -S \"C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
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
            "name": "aipets 状态上报",
            "command": "python3 -S \"/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "commandWindows": "python -S \"C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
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
            "name": "aipets 状态上报",
            "command": "python3 -S \"/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "commandWindows": "python -S \"C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "timeout": 10
          }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "name": "aipets 状态上报",
            "command": "python3 -S \"/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "commandWindows": "python -S \"C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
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
            "name": "aipets 状态上报",
            "command": "python3 -S \"/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "commandWindows": "python -S \"C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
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
            "name": "aipets 状态上报",
            "command": "python3 -S \"/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "commandWindows": "python -S \"C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "timeout": 10
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "name": "aipets 状态上报",
            "command": "python3 -S \"/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "commandWindows": "python -S \"C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

`UserPromptSubmit` 与 `Stop` 不带 `matcher`（这两个事件没有可匹配的对象）；`matcher` 只对 `PreToolUse` / `PermissionRequest` / `PostToolUse` 生效，过滤的是工具名，`*` 表示全部。

## 验证

先确认桥可用：

```bash
curl -s http://127.0.0.1:8766/health
```

再用合成事件走一遍（Windows 下 PowerShell 直接管道即可）：

```powershell
'{"hook_event_name":"UserPromptSubmit","session_id":"mcode-test","prompt":"hello","prompt_id":"p-1"}' | python -S "C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py"
'{"hook_event_name":"PreToolUse","session_id":"mcode-test","tool_name":"bash","tool_input":{}}' | python -S "C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py"
'{"hook_event_name":"PermissionRequest","session_id":"mcode-test","tool_name":"bash","tool_input":{}}' | python -S "C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py"
'{"hook_event_name":"Stop","session_id":"mcode-test"}' | python -S "C:/Users/<用户名>/.minimax/hooks/aipets_mcode_status.py"
```

每条都应当：退出码 0、stdout 为空；日志里依次出现 `thinking`、`running`、`waiting`、`success`；`~/.aipets/overlay-state.json` 的 `label` 是 `MCode`。

最后在 MCode 里正常发一条消息，确认日志新增了本会话的行（`task=mcode-<prompt_id>`）。

## 与 Trae / CodeBuddy 接入的差异

| 项 | CodeBuddy | Trae | MCode |
|---|---|---|---|
| 配置文件 | `~/.codebuddy/settings.json` | `~/.trae-cn/hooks.json` | `~/.minimax/hooks.json` 或 `<项目>/.minimax/hooks.json` |
| 配置结构 | 直接放 `hooks` 字段 | `{"version":1,"hooks":{...}}` | `{"enabled":true,"hooks":{...}}` |
| 权限等待 | `Notification` 的 `permission_prompt` + 桥盯转录 | `Notification` 的 `permission_prompt` | 独立的 `PermissionRequest` 事件，不用盯转录 |
| 卡片等待 | `PreToolUse` 点完才补发，靠桥盯转录 | `Notification` 直接给类型 | `PreToolUse`（`ask_user`）直接能看出在等用户 |
| stdout | 必须输出 `{"continue":true}` | 必须输出 `{"continue":true}` | **必须为空**（纯文本会进 Agent 上下文） |
| 退出码 | 非 0 = 阻止 | `2` = 阻断 | `2` = 阻断 |
| 环境变量 | 全量继承 | 全量继承 | 只透传白名单，token 只能读文件 |
| Hook 状态目录 | `~/.aipets/codebuddy_hooks_state/` | `~/.aipets/trae_hooks_state/` | `<DATA_DIR>/v2/hook-data/user/aipets-state/` |
| 会话结束 | `SessionEnd` | 无 | `SessionEnd`（reason: clear/logout/resume/other） |

## 已知限制

- `PostToolUse` 的失败判断依赖 `tool_response` 里的 `is_error` / `exit_code` / `success` 字段与 `Error:`、`Traceback` 等文本关键字，MCode 没公开这个结构，版本升级可能要调。
- 提问卡片被取消的判断依赖返回文本里的「用户取消 / declined / cancelled」等措辞。
- `PermissionRequest` 与 `PreToolUse` 的先后顺序不保证，极端情况下状态会短暂跳变，脚本本身不依赖顺序。
- 只上报工具名、任务标题和状态摘要，不上报 prompt 全文或工具输出内容。
- Hook 失败只写日志文件，Agent 流程不受影响；临时关闭上报可以删掉 `hooks` 里对应的分组。
- 唯一无法兜底的情况是命令根本起不来（解释器路径写错）：MCode 会把非 0 退出码记成失败，`2` 还会被当成阻断错误。改完配置先用上面的「验证」跑一遍。
