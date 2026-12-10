#!/usr/bin/env python3
"""MiniMax Code (MCode) Hook 回调：把会话与工具事件上报到噼里啪啦本机桥。

MCode 的 Hook 运行时有几条硬规则，脚本必须照着来，否则会把 Agent 弄挂：

  * stdout 恒为空、退出码恒为 0。stdout 里的纯文本会被当成给 Agent 的补充上下文
    （UserPromptSubmit、SessionStart 最明显），结构化 JSON 只用于权限决策一类的
    结论；本脚本只是旁路上报，两样都不该产生。退出码 2 是阻断性错误
    （PreToolUse 等价于拒绝这次工具调用），所以永远不返回 2。
  * 硬超时兜底。同一事件的多个 Hook 共用 15 秒，SessionEnd 只有 3 秒，
    卡在 stdin、磁盘或网络上都会拖住这一轮，所以 2.5 秒到点直接退出。
  * stderr 恒为空。只有退出码 2 时 stderr 才会进入 Agent 上下文。
  * 环境变量被裁剪过。MCode 只透传 PATH / HOME / USERPROFILE / TEMP 等白名单变量，
    所以 token、端口一律从 ~/.aipets/config.json 读，不依赖环境变量。

上报走 socket 直连而不是 urllib（后者会初始化 ssl 与 Windows 证书库），
脚本只用标准库，建议用 python -S 启动：跳过 site 初始化在本机快 4~10 倍。
"""

import json
import os
import socket
import sys
import threading
import time

# ---------------------------------------------------------------- 常量

BRIDGE_CONFIG = os.path.join(os.path.expanduser("~"), ".aipets", "config.json")
DEFAULT_PORT = 8766
SOURCE = "mcode"
LABEL = "MCode"

# MCode 数据目录：用户级 Hook 配置写 <DATA_DIR>/hooks.json，
# Hook 自己的状态与日志放 <DATA_DIR>/v2/hook-data/user/（运行时给本地 Hook 留的位置）
DATA_DIR = os.environ.get("MINIMAX_DATA_DIR") or os.path.join(os.path.expanduser("~"), ".minimax")
HOOK_DATA_DIR = os.path.join(DATA_DIR, "v2", "hook-data", "user")
STATE_DIR = os.path.join(HOOK_DATA_DIR, "aipets-state")
LOG_PATH = os.path.join(HOOK_DATA_DIR, "aipets-hook.log")
LOG_LIMIT = 256 * 1024
STATE_TTL = 7 * 24 * 3600
STATE_LIMIT = 200

HOOKS_FILE = "hooks.json"
INSTALL_SUBDIR = "hooks"
INSTALL_FILE = "aipets_mcode_status.py"
HANDLER_NAME = "aipets 状态上报"
HANDLER_TIMEOUT = 10

DEADLINE_SECONDS = 2.5
BRIDGE_TIMEOUT = 1.0
TITLE_LIMIT = 60

# 注册的事件。UserPromptSubmit / Stop 不带 matcher（这两个事件没有可匹配的对象）
REGISTERED_EVENTS = (
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "Stop",
    "SessionEnd",
)
MATCHER_EVENTS = {"PreToolUse", "PermissionRequest", "PostToolUse"}

# 提问类工具：调用后必须等用户回答，PreToolUse 阶段就该切到「待确认」
ASK_TOOLS = {"ask_user", "ask_followup_question", "request_user_input"}

_STARTED_AT = time.time()


# ---------------------------------------------------------------- 小工具

def timestamp():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def read_json(path, fallback=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return fallback
    return data if isinstance(data, dict) else fallback


def write_json(path, data):
    """原子写：临时文件名带 PID + 随机数，避免并发 Hook 共用 .tmp 撞车。"""
    payload = json.dumps(data, ensure_ascii=False, indent=2)
    for attempt in range(3):
        tmp = "{}.{}.{}.tmp".format(path, os.getpid(), os.urandom(4).hex())
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.replace(tmp, path)
            return True
        except OSError:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            time.sleep(0.02 * (attempt + 1))
    return False


def log_line(text):
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        if os.path.exists(LOG_PATH) and os.path.getsize(LOG_PATH) > LOG_LIMIT:
            with open(LOG_PATH, "r", encoding="utf-8", errors="replace") as handle:
                keep = handle.read()[-(LOG_LIMIT // 2):]
            with open(LOG_PATH, "w", encoding="utf-8") as handle:
                handle.write(keep)
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(text)
    except OSError:
        pass


def start_deadline():
    """到点直接退出，保证 Hook 永远不会拖住 Agent 的一轮。"""
    def bail():
        time.sleep(DEADLINE_SECONDS)
        os._exit(0)

    try:
        threading.Thread(target=bail, name="aipets-deadline", daemon=True).start()
    except Exception:
        pass


# ---------------------------------------------------------------- 任务状态

class Task:
    """当前任务：taskId、标题、最近一次上报的状态。"""

    def __init__(self, data=None):
        data = data if isinstance(data, dict) else {}
        self.task_id = str(data.get("taskId") or "")
        self.title = str(data.get("title") or "")
        self.state = str(data.get("state") or "idle")
        self.terminal = bool(data.get("terminal"))
        self.prompt_id = str(data.get("prompt_id") or "")
        self.turn_id = str(data.get("turn_id") or "")
        self.ts = int(data.get("ts") or 0)

    def to_dict(self):
        return {
            "taskId": self.task_id,
            "title": self.title,
            "state": self.state,
            "terminal": self.terminal,
            "prompt_id": self.prompt_id,
            "turn_id": self.turn_id,
            "ts": int(time.time()),
        }

    def restart(self, title, prompt_id="", turn_id=""):
        """UserPromptSubmit：新的一条消息 = 新任务，taskId 跟着 prompt_id 走。"""
        seed = prompt_id or "{}-{}".format(int(time.time()), os.urandom(4).hex())
        self.task_id = "mcode-{}".format(seed)
        self.title = title
        self.state = "thinking"
        self.terminal = False
        self.prompt_id = prompt_id
        self.turn_id = turn_id
        self.ts = int(time.time())

    def ensure(self, title="MCode 任务"):
        """没有任务映射时补一个（例如漏掉了 UserPromptSubmit）。"""
        if not self.task_id:
            self.restart(title)
        return self

    def finish(self):
        self.terminal = True


def state_path(session_id):
    """每个会话一个文件：并发 Hook 各写各的，不会互相覆盖。"""
    key = str(session_id)
    safe = "".join(char if (char.isalnum() or char in "-_") else "_" for char in key)[:48]
    digest = 0
    for byte in key.encode("utf-8", "replace"):
        digest = (digest * 131 + byte) & 0xFFFFFFFF
    return os.path.join(STATE_DIR, "{}-{}.json".format(safe or "session", digest))


def load_task(session_id):
    return Task(read_json(state_path(session_id), {}))


def save_task(session_id, task):
    write_json(state_path(session_id), task.to_dict())
    prune_state()


def prune_state():
    """状态文件按会话拆开，过期的删掉，超出上限就淘汰最旧的。"""
    try:
        names = [name for name in os.listdir(STATE_DIR) if name.endswith(".json")]
    except OSError:
        return
    now = time.time()
    alive = []
    for name in names:
        full = os.path.join(STATE_DIR, name)
        try:
            mtime = os.path.getmtime(full)
        except OSError:
            continue
        if now - mtime > STATE_TTL:
            try:
                os.unlink(full)
            except OSError:
                pass
        else:
            alive.append((mtime, full))
    for _, full in sorted(alive)[:max(0, len(alive) - STATE_LIMIT)]:
        try:
            os.unlink(full)
        except OSError:
            pass


# ---------------------------------------------------------------- 事件上下文

class Context:
    """一次 Hook 调用的上下文：原始事件 + 当前任务。"""

    def __init__(self, payload, task):
        self.payload = payload
        self.task = task

    def text(self, key, fallback="", limit=TITLE_LIMIT):
        value = self.payload.get(key)
        if not isinstance(value, str):
            return fallback
        value = " ".join(value.split())
        return value[:limit] or fallback

    @property
    def tool(self):
        return self.text("tool_name", "工具", 40)

    @property
    def is_ask_tool(self):
        return self.tool.strip().lower() in ASK_TOOLS

    @property
    def turn_id(self):
        return str(self.payload.get("turn_id") or "")

    @property
    def prompt_id(self):
        return str(self.payload.get("prompt_id") or "")


def detect_failure(response):
    """从 tool_response 判断工具是否失败，返回错误描述；None 表示没失败。"""
    if isinstance(response, dict):
        if response.get("is_error") is True:
            detail = response.get("error") or response.get("stderr") or ""
            return str(detail)[:120] or "工具返回错误"
        code = response.get("exit_code")
        if code is None:
            code = response.get("exitCode")
        if isinstance(code, int) and not isinstance(code, bool) and code != 0:
            return "退出码 {}".format(code)
        if response.get("success") is False or response.get("ok") is False:
            return "工具返回失败"
        detail = response.get("error") or response.get("stderr")
        if isinstance(detail, str) and detail.strip():
            return detail.strip()[:120]
    elif isinstance(response, str):
        text = response.strip()
        if text.startswith(("Error:", "Traceback", "失败：", "失败:")):
            return text[:120]
    return None


def detect_declined(response):
    """提问卡片被用户取消的几种常见措辞。"""
    if isinstance(response, str):
        text = response
    else:
        try:
            text = json.dumps(response, ensure_ascii=False)
        except (TypeError, ValueError):
            text = str(response)
    text = text[:200]
    lowered = text.lower()
    if any(word in lowered for word in ("declined", "cancelled", "canceled", "user rejected")):
        return True
    return any(word in text for word in ("用户取消", "已取消", "未选择"))


# ---------------------------------------------------------------- 事件处理

def on_session_start(ctx):
    ctx.task.restart("会话启动")
    ctx.task.finish()
    return "idle", "会话已启动"


def on_user_prompt(ctx):
    title = ctx.text("prompt", "MCode 任务")
    ctx.task.restart(title, ctx.prompt_id, ctx.turn_id)
    return "thinking", "开始分析：{}".format(title)


def on_pre_tool_use(ctx):
    ctx.task.ensure()
    if ctx.is_ask_tool:
        # 提问卡片：不回答这个工具就不会返回，先切到待确认
        return "waiting", "等待你回答：{}".format(ctx.tool)
    return "running", "调用工具 {}".format(ctx.tool)


def on_permission_request(ctx):
    # MCode 直接给出「工具在等权限决定」这个事件，不用像 CodeBuddy 那样盯转录
    ctx.task.ensure()
    return "waiting", "等待你确认：{}".format(ctx.tool)


def on_post_tool_use(ctx):
    ctx.task.ensure()
    failure = detect_failure(ctx.payload.get("tool_response"))
    if failure:
        ctx.task.finish()
        return "error", "工具 {} 失败：{}".format(ctx.tool, failure)
    if ctx.is_ask_tool:
        if detect_declined(ctx.payload.get("tool_response")):
            ctx.task.finish()
            return "idle", "已取消：{}".format(ctx.tool)
        return "running", "已收到回答，继续执行"
    return "running", "工具 {} 已完成".format(ctx.tool)


def on_stop(ctx):
    if ctx.task.terminal:
        return None
    if ctx.payload.get("stop_hook_active"):
        # Stop 被拦下后 Agent 又来一轮，说明这一轮还没结束
        return "running", "继续处理"
    previous = ctx.task.state
    ctx.task.finish()
    if previous == "waiting":
        # 停在待确认上就结束，通常是用户关掉了卡片
        return "idle", "已取消或结束"
    return "success", "任务已完成"


def on_session_end(ctx):
    ctx.task.ensure()
    ctx.task.finish()
    return "idle", "会话已结束"


HANDLERS = {
    "SessionStart": on_session_start,
    "UserPromptSubmit": on_user_prompt,
    "PreToolUse": on_pre_tool_use,
    "PermissionRequest": on_permission_request,
    "PostToolUse": on_post_tool_use,
    "Stop": on_stop,
    "SessionEnd": on_session_end,
}


# ---------------------------------------------------------------- 本机桥

def notify_bridge(task, state, message):
    config = read_json(BRIDGE_CONFIG, {}) or {}
    token = str(config.get("token") or "")
    if not token:
        log_line("{} note=未读到 token，跳过上报\n".format(timestamp()))
        return
    try:
        port = int(config.get("port") or DEFAULT_PORT)
    except (TypeError, ValueError):
        port = DEFAULT_PORT

    payload = {
        "token": token,
        "taskId": task.task_id,
        "source": SOURCE,
        "state": state,
        "label": LABEL,
        "title": task.title,
        "message": message,
        "ts": int(time.time()),
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    head = (
        "POST /notify HTTP/1.1\r\n"
        "Host: 127.0.0.1:{}\r\n"
        "Content-Type: application/json; charset=utf-8\r\n"
        "Content-Length: {}\r\n"
        "Connection: close\r\n\r\n"
    ).format(port, len(body)).encode("ascii")
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=BRIDGE_TIMEOUT) as conn:
            conn.sendall(head + body)
            reply = conn.recv(1024).decode("utf-8", "replace")
    except OSError as exc:
        log_line("{} note=上报失败：{}\n".format(timestamp(), exc))
        return
    if '"ok":true' not in reply.replace(" ", ""):
        # token 不对（401）时桥会拒绝，日志里要留痕，否则排查会以为「宠物没变」
        log_line("{} note=桥返回异常：{}\n".format(timestamp(), reply.strip()[-160:]))


def log_event(payload, task, state, message):
    log_line("{} event={} tool={} state={} run_ms={} task={} msg={}\n".format(
        timestamp(),
        payload.get("hook_event_name") or "-",
        payload.get("tool_name") or "-",
        state,
        int((time.time() - _STARTED_AT) * 1000),
        task.task_id,
        message,
    ))


# ---------------------------------------------------------------- 安装

def hook_is_ours(group):
    if not isinstance(group, dict):
        return False
    for handler in group.get("hooks") or []:
        if not isinstance(handler, dict):
            continue
        for key in ("command", "commandWindows", "command_windows"):
            if INSTALL_FILE in str(handler.get(key) or ""):
                return True
    return False


def interpreter():
    """用当前解释器的绝对路径：PATH 里没有 python 时 Hook 也起得来。"""
    exe = sys.executable or ""
    if not exe:
        return "python"
    return exe.replace("\\", "/")


def build_commands(script_path):
    normalized = script_path.replace("\\", "/")
    runner = '"{}" -S "{}"'.format(interpreter(), normalized)
    return {"command": runner, "commandWindows": runner}


def install(data_dir=None):
    """把脚本复制到 MCode 数据目录，并把七个事件合并进 hooks.json。"""
    target_dir = os.path.abspath(os.path.expanduser(data_dir or DATA_DIR))
    install_dir = os.path.join(target_dir, INSTALL_SUBDIR)
    os.makedirs(install_dir, exist_ok=True)
    script_path = os.path.join(install_dir, INSTALL_FILE)
    source = os.path.abspath(__file__)
    if os.path.abspath(script_path) != source:
        with open(source, "rb") as handle:
            payload = handle.read()
        with open(script_path, "wb") as handle:
            handle.write(payload)

    commands = build_commands(script_path)
    config_path = os.path.join(target_dir, HOOKS_FILE)
    config = read_json(config_path, {}) or {}
    # 用户级 hooks.json 必须带 enabled: true，否则一个 Hook 都不会跑
    config["enabled"] = True
    hooks = config.get("hooks")
    if not isinstance(hooks, dict):
        hooks = {}

    for event in REGISTERED_EVENTS:
        groups = hooks.get(event)
        if not isinstance(groups, list):
            groups = []
        groups = [group for group in groups if not hook_is_ours(group)]
        group = {
            "hooks": [{
                "type": "command",
                "name": HANDLER_NAME,
                "command": commands["command"],
                "commandWindows": commands["commandWindows"],
                "timeout": HANDLER_TIMEOUT,
            }]
        }
        if event in MATCHER_EVENTS:
            group["matcher"] = "*"
        groups.append(group)
        hooks[event] = groups

    config["hooks"] = hooks
    write_json(config_path, config)
    print("已安装 Hook 脚本：{}".format(script_path))
    print("已写入 Hook 配置：{}".format(config_path))
    print("Hook 从下一轮对话开始生效；确认「设置 > 钩子」里的全局开关已启用。")
    return 0


def uninstall(data_dir=None):
    """移除本 Hook（其它 Hook 保留）。"""
    target_dir = os.path.abspath(os.path.expanduser(data_dir or DATA_DIR))
    config_path = os.path.join(target_dir, HOOKS_FILE)
    config = read_json(config_path, {})
    hooks = config.get("hooks") if isinstance(config, dict) else None
    if isinstance(hooks, dict):
        for event in list(hooks.keys()):
            groups = hooks.get(event)
            if not isinstance(groups, list):
                continue
            kept = [group for group in groups if not hook_is_ours(group)]
            if kept:
                hooks[event] = kept
            else:
                hooks.pop(event, None)
        config["hooks"] = hooks
        write_json(config_path, config)
    script_path = os.path.join(target_dir, INSTALL_SUBDIR, INSTALL_FILE)
    try:
        os.unlink(script_path)
    except OSError:
        pass
    print("已移除 aipets Hook：{}".format(config_path))
    return 0


def option_value(argv, name):
    if name in argv:
        index = argv.index(name)
        if index + 1 < len(argv):
            return argv[index + 1]
    return None


# ---------------------------------------------------------------- 入口

def read_stdin_payload():
    try:
        raw = sys.stdin.buffer.read()
    except Exception:
        return None
    if not raw:
        return None
    # 有些 Windows 工具写 stdin 会带 BOM，先剥掉再解析
    text = raw.decode("utf-8", "replace").lstrip("\ufeff").strip()
    try:
        payload = json.loads(text)
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def run_hook():
    payload = read_stdin_payload()
    if payload is None:
        return
    session_id = str(payload.get("session_id") or "unknown")
    task = load_task(session_id)
    ctx = Context(payload, task)
    handler = HANDLERS.get(str(payload.get("hook_event_name") or ""))
    result = handler(ctx) if handler else None
    if result:
        task.state = result[0]
    save_task(session_id, task)
    if result:
        log_event(payload, task, result[0], result[1])
        notify_bridge(task, result[0], result[1])


def main(argv):
    if "--install" in argv:
        try:
            return install(option_value(argv, "--data-dir"))
        except Exception as exc:
            print("安装失败：{}".format(exc), file=sys.stderr)
            return 1
    if "--uninstall" in argv:
        try:
            return uninstall(option_value(argv, "--data-dir"))
        except Exception as exc:
            print("卸载失败：{}".format(exc), file=sys.stderr)
            return 1
    start_deadline()
    try:
        run_hook()
    except BaseException as exc:
        log_line("{} note=Hook 处理异常：{}\n".format(timestamp(), exc))
    # stdout 保持为空：MCode 会把纯文本当成给 Agent 的补充上下文
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
