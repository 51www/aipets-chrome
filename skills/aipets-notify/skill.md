---
name: aipets-notify
description: Notify the local "噼里啪啦 / aipets" Chrome extension about AI task status by POSTing to the local bridge at http://127.0.0.1:8766/notify. Trigger automatically whenever this skill is referenced or loaded by a project (via config, @-mention, or project rules), without waiting for an explicit user request. Also use when the user asks to notify 噼里啪啦/aipets, or when reporting task state transitions (idle/thinking/running/waiting/success/error) from Doubao, WorkBuddy, Cursor, or similar clients.
---
# Skill：噼里啪啦通知

## 用途

这个 skill 只做一件事：调用本机桥接口，把任务状态通知到 Chrome 扩展「噼里啪啦」。

它不监听任务状态，不读取窗口标题，不读取剪贴板，也不依赖任何特定客户端的官方接口。

适用客户端：

- 豆包
- Work Buddy
- 其他能发起 HTTP 请求或执行本地命令的 AI 客户端

## 触发规则

**自动触发机制**：只要 Agent 中引用了本 skill（客户端配置加载、对话中 @ 引用本文件、或项目规则/文档中引用），通知能力即自动启用。此后由 Agent 在任务过程中**依据自身状态自动上报**，全程不需要用户或外部程序手动告知、手动触发或显式下令——引用即启用，状态变化即通知。

**触发时机（由 Agent 状态自动驱动）**：

| Agent 所处状态 | 自动上报的 state | 触发说明 |
|---|---|---|
| 开始思考、分析、规划 | `thinking` | Agent 一进入思考阶段就自动触发 |
| 正在执行、生成内容、调用工具、写代码 | `running` | Agent 进入工作阶段时自动触发；首次被引用时也立即上报一次 |
| 需要停下等待用户确认 | `waiting` | 需要用户介入时自动触发 |
| 工作完成、任务成功结束 | `success` | 任务完成时自动触发 |
| 执行失败、工具报错 | `error` | 任务异常终止时自动触发 |
| 任务取消、无具体任务、回到空闲 | `idle` | 空闲或取消时自动触发 |

- 首次被引用时立即上报一次 `running`（无具体任务时上报 `idle`），此后随上述状态变化自动推进。
- 同一次任务从开始到结束复用同一个 `taskId`，使各状态在扩展端串成同一条任务历史。
- 不要因为「用户没有明确要求通知」而跳过：引用即启用，状态变化即上报，完全是自动行为。
- 能判断出「具体在干什么」时，顺手带上 `activity`（见下方 `activity` 说明）；判断不了就不传，保持默认表现。

### 必须照做的执行清单（最容易出错的地方）

前两条是实测最高频的失败模式：**工具都跑起来了却没上报 `running`**、**活干完了却没上报 `success`**，宠物因此卡在错误状态。按下面五个动作点逐条执行，不要凭感觉：

1. **动手前**：确定任务后、调用第一个工具之前，先发一次 `running`。
2. **每次调用工具前**：读文件、跑命令、搜索、生成图片、写代码——每次开始新一轮操作时补发一次 `running`（同一 `taskId`，有进度就带 `progress`）。这一步是「工具在跑但宠物没动」的唯一解。
3. **长任务**：单个任务超过 2 分钟还没收尾，每 2 分钟补发一次 `running`。桥有 3 分钟静默兜底（无任何事件会自动回落 `idle`），但兜底只是保险，不能代替主动上报。
4. **回复发出前**：必须做一次**收尾上报**，二选一（见下一节）：`success` 或 `waiting`。绝不允许多轮对话结束时宠物还停在 `running`。
5. **不回复的场合**：纯闲聊、只答一句话、任务被取消，收尾报 `idle`。

硬性约束：

- 一轮对话里**至少要有一头一尾**：`running`（或 `thinking`）开始，`success`/`waiting`/`idle` 结束。
- 不允许只发一次 `running` 然后就不管了；也不允许只发 `success` 而中间全程没有任何 `running`。
- 拿不准该报什么，就按「用户还需不需要做事」判断，别报 `thinking` 糊过去。

## 支持的状态

| 状态 | 含义 | 扩展表现 |
|---|---|---|
| `idle` | 空闲、待机、任务取消 | 回到待机 |
| `thinking` | 正在思考、分析、规划 | 思考动画，不弹通知 |
| `running` | 正在执行、生成、调用工具、写代码 | 工作动画，不弹通知 |
| `waiting` | 需要用户确认或补充信息 | 最高优先级提醒，带声音 |
| `success` | 任务完成 | 成功动画和成功提示音 |
| `error` | 任务失败 | 失败动画和失败提示音 |

豆包、Work Buddy 在思考或执行阶段应上报 `thinking` 或 `running`，不要使用 `waiting`。

### activity：具体在干什么（可选）

主状态表达「在哪个阶段」，`activity` 进一步告诉宠物「具体在干嘛」，宠物会换对应姿态、道具和气泡文案；**不传时行为与原来完全一致**。建议按场景传：

| 场景 | state | activity |
|---|---|---|
| 开始分析、规划思路 | `thinking` | `plan` |
| 正在读文件、查资料、看代码 | `running` | `read` |
| 写代码、改文档、生成内容 | `running` | `write` |
| 跑命令、执行脚本、部署 | `running` | `command` |
| 搜索、查网页、调研 | `running` | `web` |
| 调用 MCP / 外部工具 | `running` | `mcp` |
| 分派子任务 / 多步并行 | `running` | `subagent` |
| 等用户确认、提问、等授权 | `waiting` | `ask` / `permission` |
| 等用户审阅文档或方案 | `waiting` | `review` |
| 任务完成 | `success` | `done` |

允许值：`session / plan / read / write / command / web / subagent / mcp / ask / permission / review / compact / task / done / bye`，传其他值脚本会报错（退出码 1）。

## 状态映射建议

| 客户端阶段 | state |
|---|---|
| 用户提交任务，开始分析 | `thinking` |
| 正在写代码、生成内容、调用工具 | `running` |
| 停下来等待用户确认 | `waiting` |
| 任务完成 | `success` |
| 任务失败或工具报错 | `error` |
| 用户取消任务，回到空闲 | `idle` |

## 结束态判定：success 还是 waiting

一轮回复收尾前必须先判断「用户还需不需要做事」，二选一，且必须是本轮最后一次上报：

- 回复里有问题、需要用户回答，或者要求用户确认、选择、授权、补充信息 → `waiting`
- 用户看完就行、不需要任何操作 → `success`

典型要报 `waiting` 的情况：

- 结尾在问「要不要我继续 / 选 A 还是 B / 这样可以吗」
- 需要用户提供路径、账号、素材、截图等缺失信息
- 需要用户点确认按钮、扫码、授权登录
- 中途停下来了，等用户答复才能继续（此时不要报 `success`）

判错的代价不对称：本该 `waiting` 却报了 `success`，用户会以为事情结束了，宠物也不会提醒；所以**只要这轮话里有问号、有请求确认的意味，就报 `waiting`**。

## Token 获取

优先从本地文件读取：

```text
~/.aipets/config.json
```

也可以从 Chrome 扩展 popup 直接复制。

## taskId 规则

同一个任务从开始到结束必须复用同一个 `taskId`，否则扩展无法把 `thinking → running → success` 串成同一条任务历史。

建议在任务开始时生成一次：

```text
<source>-<秒级时间戳>-<8位随机字符串>
```

示例：

```text
workbuddy-1796500000-a1b2c3d4
doubao-1796500000-e5f6g7h8
```

后续状态更新继续使用这个 `taskId`。

## 接口

```text
POST http://127.0.0.1:8766/notify
```

请求头：

```text
Content-Type: application/json; charset=utf-8
```

## 请求模板

```json
{
  "token": "从扩展 popup 或本地配置读取",
  "taskId": "workbuddy-1796500000-a1b2c3d4",
  "source": "workbuddy",
  "state": "running",
  "label": "伙伴",
  "title": "当前任务标题",
  "message": "正在生成单元测试",
  "progress": 0.4,
  "activity": "write",
  "ts": 1796500000
}
```

`source` 可由调用方决定，例如：

- `doubao`
- `workbuddy`
- `cursor`
- `other`

### `label`：谁在调用（强烈建议传）

多个智能体同时用这个桥时，`source` 只到“哪个客户端”，分不清是哪个分身。`label` 是显示在宠物头顶的 3~5 字短名，在 `waiting`、`success`、`error` 三种状态下出现：

- 不传时按 source 自动映射：`doubao`→豆包、`workbuddy`→伙伴、`codebuddy`→CodeBuddy、`cursor`→Cursor、`claude`→Claude、`other`→其他。
- 同一客户端跑多个智能体时，各自给不同的 label，如「豆包甲」「豆包乙」「代码审」；中文最多 5 个字，纯英文最多 10 个字符，超出截断。
- 脚本对应参数是 `--label`。

## 请求体编码（跨平台）

本机桥按 UTF-8 解析请求体（`bridge.js` 中 `body.toString('utf8')`），所以**必须保证发出去的 body 字节是 UTF-8**。中文变成 `?????` 只发生在一种情况：客户端把 JSON 字符串按系统默认编码转成了字节（Windows 中文系统默认 `gb2312`/GBK），而桥用 UTF-8 解码。

按客户端环境选择写法：

- **Node.js / Bun / Deno**：`fetch(url, { method:'POST', headers:{'Content-Type':'application/json; charset=utf-8'}, body: JSON.stringify(payload) })`——JS 字符串按 UTF-8 编码，安全。
- **Python 3**：`requests.post(url, json=payload)`；手写时用 `json.dumps(payload, ensure_ascii=False).encode('utf-8')`。
- **PowerShell 7+（`pwsh`）和 Windows PowerShell 5.1（`powershell.exe`）**：先把 JSON 转成 UTF-8 字节再发：

  ```powershell
  $body = @{ token='...'; taskId='...'; source='codebuddy'; state='success'; title='中文标题'; message='中文内容' } | ConvertTo-Json -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
  Invoke-RestMethod -Uri 'http://127.0.0.1:8766/notify' -Method Post -Body $bytes -ContentType 'application/json; charset=utf-8'
  ```

  5.1 默认 `gb2312`，直接传字符串必乱码；7+ 虽默认 UTF-8，显式转字节最稳。
- **curl / bash / macOS / Linux**：把 JSON 存成 UTF-8 文件再 `curl --data-binary @payload.json -H 'Content-Type: application/json; charset=utf-8' http://127.0.0.1:8766/notify`；避免在命令行直接拼中文（Windows `cmd` 会用 GBK）。

**兜底方案：`\uXXXX` 全 ASCII**。JSON 允许把任意非 ASCII 字符写成 `\uXXXX`，整个请求体变成纯 ASCII，任何系统、任何编码都不会乱。生成方式：Python `json.dumps(payload)` 默认 `ensure_ascii=True` 就会输出 `\uXXXX`；JS 可对 `JSON.stringify` 结果做正则替换。

特别注意：

- Windows PowerShell 5.1 的 `ConvertTo-Json` **不支持** `-EscapeHandling EscapeNonAscii`，那是 PS 6+ 才有的参数；改用显式 UTF-8 字节或上面的 `\uXXXX` 兜底。
- 不要依赖系统默认编码、终端 locale 或 `Content-Type` 的 charset 来「自动修正」字节——charset 只是声明，真正决定字节的是客户端的编码方式。

## Skill 指令建议

如果客户端支持自定义 skill 指令，可以使用下面这段：

```text
你是「噼里啪啦通知」skill。

只要本 skill 被项目引用或加载，就立即触发通知（无需等待用户明确要求）：
1. 判断状态：
   - 空闲、取消 -> idle
   - 思考、分析、规划 -> thinking
   - 执行、生成、调用工具、写代码 -> running
   - 需要用户确认 -> waiting
   - 完成 -> success
   - 失败 -> error
2. 从 ~/.aipets/config.json 读取 token。
3. 同一任务开始时生成一次 taskId，格式为 <source>-<秒级时间戳>-<8位随机字符串>，后续状态更新复用这个 taskId。
4. 根据当前客户端设置 source，例如 doubao 或 workbuddy。
5. 生成本次请求 JSON，字段包括 token、taskId、source、state、label、title、message、ts。
6. 向 http://127.0.0.1:8766/notify 发起 POST 请求，确保 body 是 UTF-8 字节（见「请求体编码（跨平台）」）；拿不准时用 \uXXXX 转义让请求体全 ASCII。
7. 不要监听任务状态，不要读取窗口标题，不要读取剪贴板。
8. 请求完成后，用一句话告诉用户通知结果。

上报动作点（按此执行，不要凭感觉）：
- 动手前发一次 running；
- 每开始一轮工具调用再发一次 running，长任务每 2 分钟补一次；
- 回复发出前必须收尾：要用户做事报 waiting，用户看完就行报 success，纯闲聊报 idle；
- 一轮对话必须有一头一尾，禁止只发 running 不收尾。
```

## 提醒规则

- `thinking`、`running`、`idle`：只更新图标和宠物，不弹系统通知，不播声音
- `waiting`：必弹通知，并播放待确认提示音
- `success`：弹完成通知，并播放成功提示音；勿扰时段内静默进入历史
- `error`：必弹通知，并播放失败提示音

## 注意事项

- token 错误时本机桥返回 `401`。
- **静默兜底**：`running`/`thinking` 之后如果 3 分钟没有任何新事件，本机桥会自动把宠物回落 `idle`（日志里写「宠物状态静默超过 180s，自动回落 idle」）。它只防最坏情况，不能当成正常收尾方式——只要看到宠物停在 `running`，说明 Agent 漏了收尾上报，应当立刻补一次 `success`/`waiting`/`idle`。
- 收尾自检：发出回复前问自己一句「宠物现在还在 running 吗」，是就说明还没收尾。
- 扩展未连接时，本机桥会缓存最近 20 条事件，扩展重连后补发。
- 请求体必须是 UTF-8 字节，否则 `title`/`message` 里的中文会显示为 `?????`。各系统/客户端的具体做法见上方「请求体编码（跨平台）」。

## 本机脚本（安装副本补充）

本机已装好推送脚本，路径固定，直接调用即可：

```powershell
python "C:\Users\EDY\AppData\Local\Doubao\User Data\Default\.doubao\agent_mode\workspace\.user_skills\aipets-notify\scripts\notify.py" --state running --title "任务标题" --message "说明" --task-id-file "$env:USERPROFILE\.aipets\current_task"
```

参数：`--state`（也可直接写位置参数，如 `notify.py running`）、`--title`、`--message`、`--label`（3~5 字来源名，如「豆包」「伙伴」）、`--progress 0~1`（仅 running 有意义）、`--activity`（可选子状态，如 `read` / `write` / `command` / `done`）、`--source`、`--task-id`、`--task-id-file`、`--port`、`--token`、`--dry-run`。
退出码：`0` 成功，`1` 参数错误（含 `activity` 非法值），`2` token 无效（401），`3` 本机桥连不上。

最短写法（推荐日常用，少打字就少漏报）：

```powershell
python "C:\Users\EDY\AppData\Local\Doubao\User Data\Default\.doubao\agent_mode\workspace\.user_skills\aipets-notify\scripts\notify.py" running --title "任务标题" --activity read
python "C:\Users\EDY\AppData\Local\Doubao\User Data\Default\.doubao\agent_mode\workspace\.user_skills\aipets-notify\scripts\notify.py" success --title "任务标题" --activity done
```
