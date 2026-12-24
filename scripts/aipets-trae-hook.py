#!/usr/bin/env python3
"""Trae Hook: 把会话/工具事件上报到噼里啪啦本机桥。

Hook 是旁路观察者，绝不能影响 Agent 本身，因此脚本遵守三条硬约束：

1. stdout 永远只输出 {"continue": true}。Trae 在退出码为 0 时解析 stdout，
   continue 为真即放行；退出码 2 会被当成「阻断错误」，所以脚本永远返回 0。
2. 超过 DEADLINE_SECONDS 直接输出放行并 exit(0)。Trae 对 Hook 超时的处理
   没有明确文档，卡在 stdin、网络或磁盘上都可能拖住当前工具调用。
3. 诊断信息只写 ~/.aipets/trae_hook.log，不往 stderr 输出——退出码为 2 时
   stderr 会被塞进模型上下文。设 AIPETS_HOOK_DEBUG=1 才打 stderr。

上报本身不走 urllib（会连带初始化 ssl 与 Windows 证书库），直接开本地 socket；
脚本只用标准库，建议用 `python -S` 启动：跳过 site 初始化在本机快 4~10 倍。

与 CodeBuddy 的关键差异：Trae 的 Notification 事件会直接给出通知类型
（permission_prompt / ask_user_question / document_review / browser_interaction /
idle_prompt），交互卡片等待不再需要本机桥去盯会话转录；stdin 里也没有
transcript_path 字段。
"""
import json
import os
import socket
import sys
import threading
import time
import zlib

try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

AIPETS_DIR = os.path.join(os.path.expanduser("~"), ".aipets")
CONFIG_PATH = os.path.join(AIPETS_DIR, "config.json")
# --install 用：安装位置与需要注册的事件
TRAE_DIR = os.path.join(os.path.expanduser("~"), ".trae-cn")
HOOKS_JSON_PATH = os.path.join(TRAE_DIR, "hooks.json")
INSTALL_DIR = os.path.join(TRAE_DIR, "hooks")
INSTALL_NAME = "aipets_trae_status.py"
EVENTS = ("SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Notification")
MATCHER_EVENTS = {"PreToolUse", "PostToolUse", "Notification"}
# 每个会话独立一个状态文件：并发 Hook 不再抢同一份 JSON
STATE_DIR = os.path.join(AIPETS_DIR, "trae_hooks_state")
DEFAULT_PORT = 8766
SOURCE = "trae"
LABEL = "Trae"
HTTP_TIMEOUT = 1.0
DEADLINE_SECONDS = 3.0
MAX_TITLE = 60
STATE_TTL = 7 * 24 * 3600
STATE_LIMIT = 200
NOTIFICATION_RAW_PATH = os.path.join(AIPETS_DIR, "trae_notification_raw.json")
HOOK_LOG_PATH = os.path.join(AIPETS_DIR, "trae_hook.log")
HOOK_LOG_LIMIT = 256 * 1024
# 这几种通知都是「有按钮/输入框要你处理」，可以直接报 waiting。
# idle_prompt 不在这里：它表示智能体已经完成当前任务，应该报 success。
# permission_prompt 也不在这里：本机实测 Trae 会对带 dangerouslyDisableSandbox
# 等「本可确认」的工具发这条通知，但批准由规则直接完成、不会真的等用户点击，
# 报 waiting 会让宠物误报待确认；真正等待输入的仍是下面三类。
WAITING_NOTIFICATIONS = {
    "ask_user_question",
    "document_review",
    "browser_interaction",
}
WAITING_MESSAGES = {
    "ask_user_question": "需要你补充信息",
    "document_review": "等待你审阅文档",
    "browser_interaction": "等待你操作浏览器",
}
INTERACTIVE_TOOLS = {"AskUserQuestion"}
# 子状态 activity：主状态不变，按工具名 / 通知类型细分「在干什么」
TOOL_ACTIVITIES = {
    "read": "read",
    "ls": "read",
    "glob": "read",
    "grep": "read",
    "notebookread": "read",
    "listdir": "read",
    "edit": "write",
    "write": "write",
    "multiedit": "write",
    "notebookedit": "write",
    "strreplace": "write",
    "bash": "command",
    "runcommand": "command",
    "terminal": "command",
    "executecommand": "command",
    "websearch": "web",
    "webfetch": "web",
    "task": "subagent",
    "agent": "subagent",
    "askuserquestion": "ask",
    "ask_followup_question": "ask",
    "exitplanmode": "ask",
}
NOTIFICATION_ACTIVITIES = {
    "ask_user_question": "ask",
    "document_review": "review",
    "browser_interaction": "review",
}
PROCESS_STARTED_AT = time.time()


def activity_for_tool(name):
    raw = str(name or "").strip()
    if not raw:
        return ""
    lowered = raw.lower()
    if lowered.startswith("mcp__"):
        return "mcp"
    return TOOL_ACTIVITIES.get(lowered, "")


def emit_continue():
    """唯一允许写 stdout 的内容。"""
    try:
        sys.stdout.write('{"continue": true}\n')
        sys.stdout.flush()
    except Exception:
        pass


def start_deadline():
    """兜底计时器：到点直接放行退出。daemon 线程，正常结束时随进程一起消失。"""
    def bail():
        time.sleep(DEADLINE_SECONDS)
        emit_continue()
        os._exit(0)

    try:
        threading.Thread(target=bail, name="aipets-hook-deadline", daemon=True).start()
    except Exception:
        pass


def log_enabled():
    return os.environ.get("AIPETS_HOOK_LOG") != "0"


def append_line(line):
    try:
        os.makedirs(AIPETS_DIR, exist_ok=True)
        if os.path.exists(HOOK_LOG_PATH) and os.path.getsize(HOOK_LOG_PATH) > HOOK_LOG_LIMIT:
            with open(HOOK_LOG_PATH, "r", encoding="utf-8", errors="replace") as handle:
                tail = handle.read()[-(HOOK_LOG_LIMIT // 2):]
            with open(HOOK_LOG_PATH, "w", encoding="utf-8") as handle:
                handle.write(tail)
        with open(HOOK_LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line)
    except OSError:
        pass


def log(message):
    if os.environ.get("AIPETS_HOOK_DEBUG") == "1":
        try:
            print("[aipets-hook] {}".format(message), file=sys.stderr)
        except Exception:
            pass
    if log_enabled():
        append_line("{} note={}\n".format(time.strftime("%Y-%m-%d %H:%M:%S"), message))


def load_json(path, fallback):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else fallback
    except (OSError, ValueError):
        return fallback


def save_json(path, data):
    """并发安全的原子写：多个 Hook 进程同时写同一状态时不能共用 .tmp 文件名。"""
    payload = json.dumps(data, ensure_ascii=False)
    last_error = None
    for attempt in range(3):
        tmp = "{}.{}.{}.tmp".format(path, os.getpid(), os.urandom(4).hex())
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.replace(tmp, path)
            return
        except OSError as exc:
            last_error = exc
            try:
                os.unlink(tmp)
            except OSError:
                pass
            # Windows 上目标文件被另一个进程短暂占用时，os.replace 会抛 WinError 32/5
            if attempt < 2:
                time.sleep(0.02 * (attempt + 1))
    log("写入状态文件失败：{}".format(last_error))


def session_file_path(session_id):
    """每个会话独立文件，不同 Hook 进程各写各的，没有共享文件争用。"""
    key = str(session_id)
    safe = "".join(char if (char.isalnum() or char in "-_") else "_" for char in key)[:60]
    digest = "{:08x}".format(zlib.crc32(key.encode("utf-8", "replace")) & 0xFFFFFFFF)
    return os.path.join(STATE_DIR, "{}-{}.json".format(safe or "unknown", digest))


def read_sessions():
    result = {}
    try:
        names = os.listdir(STATE_DIR)
    except OSError:
        names = []
    for name in names:
        if not name.endswith(".json"):
            continue
        entry = load_json(os.path.join(STATE_DIR, name), {})
        key = entry.get("session_id")
        if isinstance(key, str):
            result[key] = entry
    now = time.time()
    fresh = {}
    for key, value in result.items():
        if not isinstance(value, dict):
            continue
        try:
            ts = float(value.get("ts") or 0)
        except (TypeError, ValueError):
            continue
        if now - ts < STATE_TTL:
            fresh[key] = value
    return fresh


def write_sessions(sessions, session_id=None):
    if session_id is None:
        return
    entry = sessions.get(session_id)
    if not isinstance(entry, dict):
        return
    payload = dict(entry)
    payload["session_id"] = session_id
    save_json(session_file_path(session_id), payload)

    # 会话数量超限时按修改时间淘汰最旧的，避免无限增长
    try:
        names = [name for name in os.listdir(STATE_DIR) if name.endswith(".json")]
        if len(names) > STATE_LIMIT:
            ranked = []
            for name in names:
                full = os.path.join(STATE_DIR, name)
                try:
                    ranked.append((os.path.getmtime(full), full))
                except OSError:
                    pass
            for _, full in sorted(ranked, reverse=True)[STATE_LIMIT:]:
                try:
                    os.unlink(full)
                except OSError:
                    pass
    except OSError:
        pass


def clean_text(value, fallback, limit=MAX_TITLE):
    if not isinstance(value, str):
        return fallback
    text = " ".join(value.split())
    return text[:limit] or fallback


def append_hook_log(event_name, tool_name, state, message, activity=""):
    """每次上报留一行痕迹，方便排查「宠物没变」；设置 AIPETS_HOOK_LOG=0 可关闭。"""
    if not log_enabled():
        return
    append_line("{} event={} tool={} state={} activity={} run_ms={} msg={}\n".format(
        time.strftime("%Y-%m-%d %H:%M:%S"),
        event_name or "-",
        tool_name or "-",
        state,
        activity or "-",
        int((time.time() - PROCESS_STARTED_AT) * 1000),
        message,
    ))


def new_task(title):
    return {
        "taskId": "trae-{}-{}".format(int(time.time()), os.urandom(4).hex()),
        "title": title or "Trae 任务",
        "state": "idle",
        "ts": int(time.time()),
        "terminal": False,
    }


def ensure_entry(session_id, sessions, fallback_title):
    entry = sessions.get(session_id)
    if not entry or entry.get("terminal"):
        title = clean_text((entry or {}).get("title"), fallback_title)
        entry = new_task(title)
        sessions[session_id] = entry
    return entry


def is_interactive_tool(name):
    if not isinstance(name, str):
        return False
    if name in INTERACTIVE_TOOLS:
        return True
    lowered = name.strip().lower()
    return lowered in {item.lower() for item in INTERACTIVE_TOOLS}


def dump_notification(event):
    # 首次捕获真实 Notification 字段；需要重新捕获时设置 AIPETS_HOOK_DEBUG=1
    if os.path.exists(NOTIFICATION_RAW_PATH) and os.environ.get("AIPETS_HOOK_DEBUG") != "1":
        return
    safe = dict(event)
    save_json(NOTIFICATION_RAW_PATH, safe)
    log("Notification 原始字段已写入 {}".format(NOTIFICATION_RAW_PATH))


def interaction_declined(response):
    try:
        text = response if isinstance(response, str) else json.dumps(response, ensure_ascii=False)
    except (TypeError, ValueError):
        text = str(response)
    lowered = text.lower()
    return (
        "declined to answer" in lowered
        or "user declined" in lowered
        or "user rejected" in lowered
        or "rejected the plan" in lowered
        or "用户取消" in text
    )


def tool_failure(response):
    if isinstance(response, dict):
        detail = response.get("error") or response.get("stderr") or ""
        if response.get("is_error") is True or detail:
            return True, clean_text(str(detail), "工具返回错误", 120)
        if response.get("success") is False or response.get("ok") is False:
            return True, "工具返回失败"
        code = response.get("exit_code")
        if isinstance(code, int) and not isinstance(code, bool) and code != 0:
            return True, "退出码 {}".format(code)
    elif isinstance(response, str):
        text = response.strip()
        if text.startswith(("Error:", "Traceback", "失败：", "失败:")):
            return True, clean_text(text, "工具执行失败", 120)
    return False, ""


def completion_state(entry):
    """等待确认后直接结束通常是用户取消，报 idle 比 success 更贴近事实。"""
    if entry.get("state") == "waiting":
        return "idle", "已取消或结束", ""
    return "success", "任务已完成", "done"


def decide(event, sessions):
    name = event.get("hook_event_name") or ""
    session_id = str(event.get("session_id") or "unknown")
    entry = sessions.get(session_id)

    if name == "UserPromptSubmit":
        title = clean_text(event.get("prompt"), "Trae 任务")
        entry = new_task(title)
        sessions[session_id] = entry
        return entry, "thinking", "开始分析：{}".format(title), "plan"

    if name == "SessionStart":
        entry = new_task("会话启动")
        entry["terminal"] = True
        sessions[session_id] = entry
        return entry, "idle", "会话已启动", "session"

    if name == "Notification":
        dump_notification(event)
        # 缺少类型时按未知处理：默认成 permission_prompt 会让每条通知都报 waiting
        notification_type = clean_text(event.get("notification_type"), "", 40)
        log("Notification type={} message={}".format(
            notification_type,
            clean_text(event.get("message"), "", 80),
        ))
        if notification_type == "idle_prompt":
            # 智能体已完成当前任务；Stop 也会报 success，二者谁先到都只算一次
            if entry and entry.get("terminal"):
                return None
            if not entry:
                # 状态文件写不进去（例如 Hook 在沙箱里运行）时也必须收尾，否则宠物停在 running
                entry = new_task("Trae 任务")
            entry["terminal"] = True
            state, message, activity = completion_state(entry)
            return entry, state, message, activity
        if notification_type not in WAITING_NOTIFICATIONS:
            return None
        fallback = WAITING_MESSAGES.get(notification_type, "需要你确认或输入")
        message = clean_text(event.get("message"), fallback, 160)
        entry = ensure_entry(session_id, sessions, fallback)
        return entry, "waiting", message, NOTIFICATION_ACTIVITIES.get(notification_type, "")

    if name == "Stop":
        if entry and entry.get("terminal"):
            return None
        if not entry:
            # 状态文件写不进去（例如 Hook 在沙箱里运行）时也必须收尾，否则宠物停在 running
            entry = new_task("Trae 任务")
        entry["terminal"] = True
        state, message, activity = completion_state(entry)
        return entry, state, message, activity

    if name in ("PreToolUse", "PostToolUse"):
        entry = ensure_entry(session_id, sessions, "Trae 任务")
        tool = clean_text(event.get("tool_name"), "工具", 40)
        interactive = is_interactive_tool(tool)
        activity = activity_for_tool(event.get("tool_name"))
        if name == "PreToolUse":
            # 交互卡片的等待由 Notification 的 permission_prompt / ask_user_question 上报，
            # 这里只表示工具即将执行（用户点确认后紧跟着的 PostToolUse 会再刷成 running）。
            return entry, "running", "调用工具 {}".format(tool), activity
        failed, detail = tool_failure(event.get("tool_response"))
        if failed:
            entry["terminal"] = True
            return entry, "error", "工具 {} 失败：{}".format(tool, detail), ""
        if interactive and interaction_declined(event.get("tool_response")):
            entry["terminal"] = True
            return entry, "idle", "已取消：{}".format(tool), ""
        if interactive:
            return entry, "running", "已收到确认，继续执行", activity
        return entry, "running", "工具 {} 已完成".format(tool), activity

    return None


def group_is_ours(group):
    if not isinstance(group, dict):
        return False
    for hook in group.get("hooks") or []:
        command = str(hook.get("command") or "") if isinstance(hook, dict) else ""
        if INSTALL_NAME in command or "aipets-trae-hook.py" in command:
            return True
    return False


def install_hooks():
    """把脚本复制到 ~/.trae-cn/hooks，并把六个事件合并进 ~/.trae-cn/hooks.json。"""
    source = os.path.abspath(__file__)
    os.makedirs(INSTALL_DIR, exist_ok=True)
    dest = os.path.join(INSTALL_DIR, INSTALL_NAME)
    if os.path.abspath(dest) != source:
        with open(source, "rb") as handle:
            payload = handle.read()
        with open(dest, "wb") as handle:
            handle.write(payload)

    command = 'python -S "{}"'.format(dest.replace("\\", "/"))
    config = load_json(HOOKS_JSON_PATH, {})
    if not isinstance(config, dict) or not config:
        config = {"version": 1, "hooks": {}}
    config.setdefault("version", 1)
    hooks = config.get("hooks")
    if not isinstance(hooks, dict):
        hooks = {}
        config["hooks"] = hooks

    for event in EVENTS:
        groups = hooks.get(event)
        if not isinstance(groups, list):
            groups = []
        groups = [group for group in groups if not group_is_ours(group)]
        group = {"hooks": [{"type": "command", "command": command, "timeout": 10}]}
        if event in MATCHER_EVENTS:
            group["matcher"] = "*"
        groups.append(group)
        hooks[event] = groups

    save_json(HOOKS_JSON_PATH, config)
    print("已安装 Hook 脚本：{}".format(dest))
    print("已写入 Hook 配置：{}".format(HOOKS_JSON_PATH))
    print("还需在 Trae 设置 > Hooks 中把运行方式改为「本地自动运行」，并确认 Hook 开关已启用。")


def post_json(port, payload):
    """本地 HTTP POST。用 socket 直连，避免 urllib 拉起 ssl 与证书库拖慢启动。"""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    head = (
        "POST /notify HTTP/1.1\r\n"
        "Host: 127.0.0.1:{}\r\n"
        "Content-Type: application/json; charset=utf-8\r\n"
        "Content-Length: {}\r\n"
        "Connection: close\r\n\r\n"
    ).format(port, len(body)).encode("ascii")
    with socket.create_connection(("127.0.0.1", port), timeout=HTTP_TIMEOUT) as conn:
        conn.sendall(head + body)
        chunks = []
        total = 0
        while True:
            chunk = conn.recv(4096)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > 8192:
                break
    return b"".join(chunks).decode("utf-8", "replace")


def report(task_id, state, title, message, activity=""):
    config = load_json(CONFIG_PATH, {})
    token = os.environ.get("AIPETS_TOKEN") or config.get("token")
    if not token:
        log("未读到 token，跳过上报")
        return
    try:
        port = int(os.environ.get("AIPETS_PORT") or config.get("port") or DEFAULT_PORT)
    except (TypeError, ValueError):
        port = DEFAULT_PORT

    payload = {
        "token": str(token),
        "taskId": task_id,
        "source": SOURCE,
        "state": state,
        "label": LABEL,
        "title": title,
        "message": message,
        "ts": int(time.time()),
    }
    # 子状态 activity：具体在干什么（读文件 / 写命令 / 等你审阅…），旧版桥会忽略未知字段
    if activity:
        payload["activity"] = activity
    try:
        raw = post_json(port, payload)
        if '"ok":true' not in raw.replace(" ", "").replace("\n", ""):
            log("桥返回异常：{}".format(raw[-160:]))
    except Exception as exc:
        log("上报失败：{}".format(exc))


def main():
    if "--install" in sys.argv[1:]:
        try:
            install_hooks()
            return 0
        except Exception as exc:
            print("安装失败：{}".format(exc), file=sys.stderr)
            return 1
    start_deadline()
    try:
        raw = sys.stdin.buffer.read().decode("utf-8", "replace")
        event = json.loads(raw or "{}")
        if not isinstance(event, dict):
            raise ValueError("Hook 输入不是 JSON 对象")
        session_id = str(event.get("session_id") or "unknown")
        sessions = read_sessions()
        result = decide(event, sessions)
        if result:
            entry, state, message, activity = result
            entry["state"] = state
            entry["activity"] = activity
            write_sessions(sessions, session_id)
            append_hook_log(
                event.get("hook_event_name"),
                event.get("tool_name"),
                state,
                message,
                activity,
            )
            report(entry["taskId"], state, entry["title"], message, activity)
        else:
            write_sessions(sessions, session_id)
    except BaseException as exc:
        log("处理 Hook 失败：{}".format(exc))
    emit_continue()
    return 0


if __name__ == "__main__":
    sys.exit(main())
