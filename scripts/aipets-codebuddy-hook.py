#!/usr/bin/env python3
"""CodeBuddy Hook: 把会话/工具事件上报到噼里啪啦本机桥。

Hook 是旁路观察者，绝不能影响 Agent 本身，因此脚本遵守三条硬约束：

1. stdout 永远只输出 {"continue": true}。CodeBuddy 只要读到它就会放行，
   即使退出码非 0（源码里 allowed 先看退出码，再被 stdout 的 continue 覆盖）。
2. 超过 DEADLINE_SECONDS 直接输出放行并 exit(0)。CodeBuddy 对 Hook 的超时是按
   “阻止操作”处理的（allowed:false），卡在 stdin、网络或磁盘上就会拦掉当前工具调用。
3. 诊断信息只写 ~/.aipets/codebuddy_hook.log，不往 stderr 输出——stderr 会被当消息
   塞进 Agent 上下文，桥没起来时会变成刷屏噪音。设 AIPETS_HOOK_DEBUG=1 才打 stderr。

上报本身不走 urllib（会连带初始化 ssl 与 Windows 证书库），直接开本地 socket；
脚本只用标准库，建议用 `python -S` 启动：跳过 site 初始化在本机快 4~10 倍，
否则光解释器启动就可能逼近 CodeBuddy 的 5 秒超时。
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
STATE_PATH = os.path.join(AIPETS_DIR, "codebuddy_hooks_state.json")
# 每个会话独立一个状态文件：并发 Hook 不再抢同一份 JSON
STATE_DIR = os.path.join(AIPETS_DIR, "codebuddy_hooks_state")
DEFAULT_PORT = 8766
SOURCE = "codebuddy"
LABEL = "CodeBuddy"
HTTP_TIMEOUT = 1.0
DEADLINE_SECONDS = 3.0
MAX_TITLE = 60
STATE_TTL = 7 * 24 * 3600
STATE_LIMIT = 200
NOTIFICATION_RAW_PATH = os.path.join(AIPETS_DIR, "codebuddy_notification_raw.json")
HOOK_LOG_PATH = os.path.join(AIPETS_DIR, "codebuddy_hook.log")
HOOK_LOG_LIMIT = 256 * 1024
# idle_prompt 只是「这轮早结束了、你一直没说话」，没有任何按钮要按，
# 不能当成「需要确认」——否则每 60 秒空闲就会让宠物自己跳到 waiting。
WAITING_NOTIFICATIONS = {"permission_prompt", "elicitation_dialog"}
INTERACTIVE_TOOLS = {"AskUserQuestion", "ask_followup_question", "ExitPlanMode"}
# 子状态 activity：主状态不变，按工具名/事件细分「在干什么」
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
    """兼容旧的整表文件；新格式逐个会话文件读取。"""
    result = {}
    legacy = load_json(STATE_PATH, {})
    old = legacy.get("sessions")
    if isinstance(old, dict):
        result.update(old)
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


def new_task(session_id, title):
    return {
        "taskId": "codebuddy-{}-{}".format(int(time.time()), os.urandom(4).hex()),
        "title": title or "CodeBuddy 任务",
        "ts": int(time.time()),
        "terminal": False,
    }


def ensure_entry(session_id, sessions, fallback_title):
    entry = sessions.get(session_id)
    if not entry or entry.get("terminal"):
        title = clean_text((entry or {}).get("title"), fallback_title)
        entry = new_task(session_id, title)
        sessions[session_id] = entry
    return entry


def is_interactive_tool(name):
    lowered = name.strip().lower()
    return name in INTERACTIVE_TOOLS or lowered in {item.lower() for item in INTERACTIVE_TOOLS}


def dump_notification(event):
    # 首次捕获真实 Notification 字段；需要重新捕获时设置 AIPETS_HOOK_DEBUG=1
    if os.path.exists(NOTIFICATION_RAW_PATH) and os.environ.get("AIPETS_HOOK_DEBUG") != "1":
        return
    safe = dict(event)
    if isinstance(safe.get("session"), dict):
        safe["session"] = "<omitted>"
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


def decide(event, sessions):
    name = event.get("hook_event_name") or ""
    session_id = str(event.get("session_id") or "unknown")
    entry = sessions.get(session_id)

    if name == "UserPromptSubmit":
        title = clean_text(event.get("prompt"), "CodeBuddy 任务")
        entry = new_task(session_id, title)
        sessions[session_id] = entry
        return entry, "thinking", "开始分析：{}".format(title), False, "plan"

    if name == "SessionStart":
        entry = new_task(session_id, "会话启动")
        entry["terminal"] = True
        sessions[session_id] = entry
        return entry, "idle", "会话已启动", True, "session"

    if name == "SessionEnd":
        entry = new_task(session_id, "CodeBuddy 任务") if not entry else entry
        entry["terminal"] = True
        sessions[session_id] = entry
        return entry, "idle", "会话已结束", True, "bye"

    if name == "PreCompact":
        # 上下文压缩期间临时演「整理行囊」，状态保持压缩前的样子，压缩完再恢复
        if not entry or entry.get("terminal"):
            return None
        prev_state = entry.get("state") if entry.get("state") in ("thinking", "running") else "running"
        entry["prev_state"] = prev_state
        entry["prev_activity"] = entry.get("activity") or ""
        return entry, prev_state, "正在压缩上下文", False, "compact"

    if name == "PostCompact":
        if not entry or entry.get("terminal"):
            return None
        prev_state = entry.get("prev_state") or entry.get("state") or "running"
        prev_activity = entry.get("prev_activity") or ""
        entry.pop("prev_state", None)
        entry.pop("prev_activity", None)
        return entry, prev_state, "上下文已整理", False, prev_activity

    if name == "Notification":
        dump_notification(event)
        notification_type = clean_text(event.get("notification_type"), "permission_prompt", 40)
        message = clean_text(event.get("message"), "需要你确认或输入", 160)
        log("Notification type={} message={}".format(notification_type, message[:80]))
        if notification_type not in WAITING_NOTIFICATIONS:
            return None
        activity = "permission" if notification_type == "permission_prompt" else "ask"
        entry = ensure_entry(session_id, sessions, message)
        return entry, "waiting", message, False, activity

    if name == "Stop":
        if not entry or entry.get("terminal"):
            return None
        entry["terminal"] = True
        return entry, "success", "任务已完成", True, "done"

    if name == "SubagentStop":
        # 子代理收工不代表整轮结束：主代理通常还在跑，只闪一下「子任务完成」
        if not entry or entry.get("terminal"):
            return None
        current_state = entry.get("state") if entry.get("state") in ("thinking", "running", "waiting") else "running"
        return entry, current_state, "子代理已完成", False, "task"

    if name in ("PreToolUse", "PostToolUse"):
        entry = ensure_entry(session_id, sessions, "CodeBuddy 任务")
        tool = clean_text(event.get("tool_name"), "工具", 40)
        interactive = is_interactive_tool(tool)
        activity = activity_for_tool(event.get("tool_name"))
        if name == "PreToolUse":
            # 注意：CodeBuddy 的交互卡片在弹出时不发 Hook，PreToolUse 是用户点完才补发的，
            # 所以这里不能报 waiting（否则会「点完才显示待确认」），卡片等待由本机桥盯转录负责。
            return entry, "running", "调用工具 {}".format(tool), False, activity
        failed, detail = tool_failure(event.get("tool_response"))
        if failed:
            entry["terminal"] = True
            return entry, "error", "工具 {} 失败：{}".format(tool, detail), True, ""
        if interactive and interaction_declined(event.get("tool_response")):
            entry["terminal"] = True
            return entry, "idle", "已取消：{}".format(tool), True, ""
        if interactive:
            return entry, "running", "已收到确认，继续执行", False, activity
        return entry, "running", "工具 {} 已完成".format(tool), False, activity

    return None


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


def report(task_id, state, title, message, transcript_path=None, activity=""):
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
    # 子状态 activity：具体在干什么（读文件 / 写代码 / 跑命令…），旧版桥会忽略未知字段
    if activity:
        payload["activity"] = activity
    # 会话转录路径给本机桥，用来在确认卡片弹出（而不是点击后）就切到待确认
    if isinstance(transcript_path, str) and transcript_path:
        payload["transcriptPath"] = transcript_path
    try:
        raw = post_json(port, payload)
        if '"ok":true' not in raw.replace(" ", "").replace("\n", ""):
            log("桥返回异常：{}".format(raw[-160:]))
    except Exception as exc:
        log("上报失败：{}".format(exc))


def main():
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
            entry, state, message, _terminal, activity = result
            entry["state"] = state
            entry["activity"] = activity
        write_sessions(sessions, session_id)
        if result:
            append_hook_log(
                event.get("hook_event_name"),
                event.get("tool_name"),
                state,
                message,
                activity,
            )
            report(
                entry["taskId"],
                state,
                entry["title"],
                message,
                event.get("transcript_path"),
                activity,
            )
    except BaseException as exc:
        log("处理 Hook 失败：{}".format(exc))
    emit_continue()
    return 0


if __name__ == "__main__":
    sys.exit(main())
